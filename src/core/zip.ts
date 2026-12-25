/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { inflateRawSync } from "node:zlib";

/** Reads single entries of a zip file through its central directory, without unpacking the rest. */

const END_SIGNATURE = 0x06_05_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
const END_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const MAX_COMMENT_BYTES = 0xff_ff;
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const STORED = 0;
const DEFLATED = 8;
/** Values that say the real one is in a zip64 record. */
const ZIP64_COUNT = 0xff_ff;
const ZIP64_SIZE = 0xff_ff_ff_ff;

/** Where the bytes of a zip file come from, so that a large one need not be held in memory. */
export interface ZipSource {
  readonly size: number;
  /** Returns fewer bytes when the range runs past the end. */
  readonly read: (start: number, length: number) => Uint8Array;
}

export interface ZipEntry {
  /** Only compared, never used as a path. */
  readonly name: string;
  readonly method: number;
  readonly packed: number;
  readonly size: number;
  readonly offset: number;
}

/** A zip file that is refused; the message says why. */
export class BadZipError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BadZipError";
  }
}

export function bytesSource(bytes: Readonly<Uint8Array>): ZipSource {
  return {
    size: bytes.byteLength,
    read: (start, length) => bytes.subarray(start, start + length),
  };
}

function viewOf(bytes: Readonly<Uint8Array>): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Where the end record starts: the last one whose comment ends the file. */
function endOffset(view: DataView): number {
  const last = view.byteLength - END_BYTES;
  for (let at = last; at >= Math.max(0, last - MAX_COMMENT_BYTES); at--) {
    if (
      view.getUint32(at, true) === END_SIGNATURE &&
      at + END_BYTES + view.getUint16(at + 20, true) === view.byteLength
    ) {
      return at;
    }
  }
  throw new BadZipError("The download is not a zip file");
}

/** The entries of the central directory. A read past the end throws a RangeError. */
export function zipEntries(source: ZipSource, maxEntries: number): readonly ZipEntry[] {
  const tailStart = Math.max(0, source.size - END_BYTES - MAX_COMMENT_BYTES);
  const tail = viewOf(source.read(tailStart, source.size - tailStart));
  const end = endOffset(tail);
  const count = tail.getUint16(end + 10, true);
  const start = tail.getUint32(end + 16, true);
  if (count === ZIP64_COUNT || start === ZIP64_SIZE) {
    throw new BadZipError("The zip file uses zip64");
  }
  if (count > maxEntries) {
    throw new BadZipError("The zip file has too many entries");
  }
  const length = tailStart + end - start;
  if (length < 0 || length > MAX_DIRECTORY_BYTES) {
    throw new BadZipError("The zip file is damaged");
  }
  const bytes = source.read(start, length);
  const view = viewOf(bytes);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (view.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      throw new BadZipError("The zip file is damaged");
    }
    // The lowest bit of the flags marks an encrypted entry.
    if (view.getUint16(at + 8, true) % 2 === 1) {
      throw new BadZipError("The zip file is encrypted");
    }
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const offset = view.getUint32(at + 42, true);
    if ([packed, size, offset].includes(ZIP64_SIZE)) {
      throw new BadZipError("The zip file uses zip64");
    }
    const nameLength = view.getUint16(at + 28, true);
    const name = bytes.subarray(at + CENTRAL_BYTES, at + CENTRAL_BYTES + nameLength);
    entries.push({
      name: new TextDecoder().decode(name),
      method: view.getUint16(at + 10, true),
      packed,
      size,
      offset,
    });
    at +=
      CENTRAL_BYTES + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return entries;
}

/** The content of one entry, refused when it is larger than `maxBytes`. */
export function unzipEntry(
  source: ZipSource,
  entry: ZipEntry,
  limit: { readonly maxBytes: number; readonly tooLarge: string },
): Uint8Array {
  const { method, offset, packed, size } = entry;
  // Packed data is never much larger than what it holds, whatever the entry claims.
  const mostPacked = limit.maxBytes + Math.ceil(limit.maxBytes / 1000) + 1024;
  if (size > limit.maxBytes || packed > mostPacked) {
    throw new BadZipError(limit.tooLarge);
  }
  if (method !== STORED && method !== DEFLATED) {
    throw new BadZipError("The zip file is compressed in an unknown way");
  }
  const header = viewOf(source.read(offset, LOCAL_BYTES));
  if (header.getUint32(0, true) !== LOCAL_SIGNATURE) {
    throw new BadZipError("The zip file is damaged");
  }
  const start = offset + LOCAL_BYTES + header.getUint16(26, true) + header.getUint16(28, true);
  if (start + packed > source.size) {
    throw new BadZipError("The zip file is cut off");
  }
  const data = source.read(start, packed);
  // The limit stops a file that unpacks to more than it declares.
  const unpacked =
    method === STORED ? data : inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
  if (unpacked.byteLength !== size) {
    throw new BadZipError("The zip file declares a wrong size");
  }
  return new Uint8Array(unpacked);
}
