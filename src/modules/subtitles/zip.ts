/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { inflateRawSync } from "node:zlib";
import { namedEpisodes } from "../../core";

/** Reads the one subtitle of a zip file, without unpacking the rest. */

const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const END_SIGNATURE = 0x06_05_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
const END_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const MAX_COMMENT_BYTES = 0xff_ff;
const STORED = 0;
const DEFLATED = 8;
/** Values that say the real one is in a zip64 record. */
const ZIP64_COUNT = 0xff_ff;
const ZIP64_SIZE = 0xff_ff_ff_ff;

export interface WantedEpisode {
  readonly season: number;
  readonly episode: number;
}

export type ZipSubtitle =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string };

interface Entry {
  /** Only compared, never used as a path. */
  readonly name: string;
  readonly method: number;
  readonly packed: number;
  readonly size: number;
  readonly offset: number;
}

class BadZipError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BadZipError";
  }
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
function entriesOf(bytes: Uint8Array, view: DataView): Entry[] {
  const end = endOffset(view);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === ZIP64_COUNT || at === ZIP64_SIZE) {
    throw new BadZipError("The zip file uses zip64");
  }
  if (count > MAX_ENTRIES) {
    throw new BadZipError("The zip file has too many entries");
  }
  const entries: Entry[] = [];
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

function isSubtitle({ name }: Entry): boolean {
  const parts = name.split(/[/\\]/u);
  return (
    /\.srt$/iu.test(name) && !parts.includes("__MACOSX") && parts.at(-1)?.startsWith(".") !== true
  );
}

function namedIn({ name }: Entry): ReturnType<typeof namedEpisodes> {
  return namedEpisodes((name.split(/[/\\]/u).at(-1) ?? "").slice(0, -".srt".length));
}

/** Whether the name states this very episode. */
function isEpisode(entry: Entry, { season, episode }: WantedEpisode): boolean {
  const named = namedIn(entry);
  return named?.season === season && named.episodes.includes(episode);
}

/** Whether the name states some other season or episode. */
function isAnother(entry: Entry, { season, episode }: WantedEpisode): boolean {
  const named = namedIn(entry);
  return (
    named !== null &&
    (named.season !== season || (named.episodes.length > 0 && !named.episodes.includes(episode)))
  );
}

function choose(entries: readonly Entry[], wanted: WantedEpisode | null): Entry {
  const subtitles = entries.filter((entry) => isSubtitle(entry));
  const [only] = subtitles;
  if (only === undefined) {
    throw new BadZipError("The zip file has no subtitle");
  }
  if (subtitles.length === 1) {
    if (wanted !== null && isAnother(only, wanted)) {
      throw new BadZipError("The zip file holds another episode");
    }
    return only;
  }
  const matching = wanted === null ? [] : subtitles.filter((entry) => isEpisode(entry, wanted));
  const [match] = matching;
  if (matching.length !== 1 || match === undefined) {
    throw new BadZipError("The zip file holds several subtitles");
  }
  return match;
}

function unpack(bytes: Uint8Array, view: DataView, entry: Entry): Uint8Array {
  const { method, offset, packed, size } = entry;
  if (size > MAX_ENTRY_BYTES) {
    throw new BadZipError("The subtitle file is over 5 MiB");
  }
  if (method !== STORED && method !== DEFLATED) {
    throw new BadZipError("The zip file is compressed in an unknown way");
  }
  if (view.getUint32(offset, true) !== LOCAL_SIGNATURE) {
    throw new BadZipError("The zip file is damaged");
  }
  const start =
    offset + LOCAL_BYTES + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
  if (start + packed > bytes.byteLength) {
    throw new BadZipError("The zip file is cut off");
  }
  const data = bytes.subarray(start, start + packed);
  // The limit stops a file that unpacks to more than it declares.
  const unpacked =
    method === STORED ? data : inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
  if (unpacked.byteLength !== size) {
    throw new BadZipError("The zip file declares a wrong size");
  }
  return new Uint8Array(unpacked);
}

/** The single subtitle, or among several the one that names the wanted episode. */
export function subtitleFromZip(bytes: Uint8Array, wanted: WantedEpisode | null): ZipSubtitle {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    return { ok: true, bytes: unpack(bytes, view, choose(entriesOf(bytes, view), wanted)) };
  } catch (error) {
    // Anything else is a read past the end or data that does not inflate.
    return {
      ok: false,
      reason: error instanceof BadZipError ? error.message : "The zip file is damaged",
    };
  }
}
