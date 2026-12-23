import { open } from "node:fs/promises";
import { toLanguageCode } from "./languages";

/** `normal` is full dialogue, `sdh` adds sound descriptions, `forced` covers foreign parts only. */
export type SubtitleVariant = "normal" | "sdh" | "forced";

/** Random access to a file's bytes; `read` returns fewer bytes only past the end. */
export interface RandomAccessReader {
  readonly size: number;
  readonly read: (offset: number, length: number) => Promise<Uint8Array>;
}

/** A subtitle track inside a Matroska or WebM file. */
export interface EmbeddedSubtitle {
  /** Null when unknown. */
  readonly language: string | null;
  readonly variant: SubtitleVariant;
  readonly codec: string;
  readonly name: string | null;
}

/** Element IDs as the Matroska specification writes them, in hexadecimal. */
const hex = (digits: string): number => Number.parseInt(digits, 16);
const ID = {
  ebml: hex("1A45DFA3"),
  docType: hex("4282"),
  segment: hex("18538067"),
  seekHead: hex("114D9B74"),
  seek: hex("4DBB"),
  seekId: hex("53AB"),
  seekPosition: hex("53AC"),
  tracks: hex("1654AE6B"),
  trackEntry: hex("AE"),
  trackType: hex("83"),
  codecId: hex("86"),
  language: hex("22B59C"),
  languageBcp47: hex("22B59D"),
  name: hex("536E"),
  flagForced: hex("55AA"),
  flagHearingImpaired: hex("55AB"),
  flagCommentary: hex("55AF"),
  flagEnabled: hex("B9"),
  cluster: hex("1F43B675"),
} as const;

const AUDIO_TRACK = 2;
const SUBTITLE_TRACK = 17;
const READ_LIMIT = 4 * 1024 * 1024;
/** The longest element header: a 4 byte ID and an 8 byte size. */
const HEADER_LENGTH = 12;
const MAX_TOP_LEVEL = 1024;
const MAX_SEEKS = 16;

/** Input that is not the Matroska this reader understands. */
class UnreadableError extends Error {
  public override name = "UnreadableError";
}

interface ElementHeader {
  readonly id: number;
  /** Null when the element has an unknown size. */
  readonly size: number | null;
  readonly length: number;
}

interface Element {
  readonly id: number;
  readonly data: Uint8Array;
}

type Read = (offset: number, length: number) => Promise<Uint8Array>;

/** A variable size integer; its leading zero bits give its length. */
function readVint(
  bytes: Uint8Array,
  { offset, maxLength }: { readonly offset: number; readonly maxLength: number },
): { length: number; marked: number; value: number | null } {
  const first = bytes[offset];
  if (first === undefined || first === 0) {
    throw new UnreadableError();
  }
  const length = Math.clz32(first) - 23;
  if (length > maxLength || offset + length > bytes.length) {
    throw new UnreadableError();
  }
  const marker = 2 ** (8 - length);
  let marked = first;
  let value = first - marker;
  let allOnes = value === marker - 1;
  for (const byte of bytes.subarray(offset + 1, offset + length)) {
    marked = marked * 256 + byte;
    value = value * 256 + byte;
    allOnes &&= byte === 255;
  }
  if (!allOnes && !Number.isSafeInteger(value)) {
    throw new UnreadableError();
  }
  return { length, marked, value: allOnes ? null : value };
}

function parseHeader(bytes: Uint8Array, offset: number): ElementHeader {
  const id = readVint(bytes, { offset, maxLength: 4 });
  const size = readVint(bytes, { offset: offset + id.length, maxLength: 8 });
  return { id: id.marked, size: size.value, length: id.length + size.length };
}

/** The elements filling a buffer. */
function children(bytes: Uint8Array): Element[] {
  const found: Element[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const header = parseHeader(bytes, offset);
    const start = offset + header.length;
    if (header.size === null || start + header.size > bytes.length) {
      throw new UnreadableError();
    }
    offset = start + header.size;
    found.push({ id: header.id, data: bytes.subarray(start, offset) });
  }
  return found;
}

function readUint(data: Uint8Array | undefined, fallback: number): number {
  if (data === undefined || data.length === 0) {
    return fallback;
  }
  if (data.length > 8) {
    throw new UnreadableError();
  }
  return data.reduce((value, byte) => value * 256 + byte, 0);
}

function readString(data: Uint8Array | undefined): string | null {
  if (data === undefined) {
    return null;
  }
  const [text = ""] = new TextDecoder("utf-8").decode(data).split("\0");
  return text === "" ? null : text;
}

type Fields = ReadonlyMap<number, Uint8Array>;

function languageTag(fields: Fields): string | null {
  return readString(fields.get(ID.languageBcp47)) ?? readString(fields.get(ID.language));
}

function toSubtitle(fields: Fields): EmbeddedSubtitle {
  const name = readString(fields.get(ID.name));
  // Matroska gives a track without a language "eng".
  const tag = languageTag(fields) ?? "eng";
  let variant: SubtitleVariant = "normal";
  if (readUint(fields.get(ID.flagForced), 0) !== 0 || /\bforced\b/iu.test(name ?? "")) {
    variant = "forced";
  } else if (
    readUint(fields.get(ID.flagHearingImpaired), 0) !== 0 ||
    /\b(?:sdh|cc)\b/iu.test(name ?? "")
  ) {
    variant = "sdh";
  }
  return {
    language: toLanguageCode(tag),
    variant,
    codec: readString(fields.get(ID.codecId)) ?? "",
    name,
  };
}

function isCommentary(fields: Fields): boolean {
  return (
    readUint(fields.get(ID.flagCommentary), 0) !== 0 ||
    /\bcommentary\b/iu.test(readString(fields.get(ID.name)) ?? "")
  );
}

/**
 * The languages that can be heard, by their code without a region. A track
 * without a language counts as unknown: many files leave it out for any language.
 */
function audioLanguages(tracks: readonly Fields[]): readonly (string | null)[] {
  const codes = tracks
    .filter((fields) => !isCommentary(fields))
    .map((fields) => toLanguageCode(languageTag(fields) ?? "")?.split("-")[0] ?? null);
  return [...new Set(codes)];
}

/** Positioned reads within the file, counted against the total limit. */
function limitedRead(reader: RandomAccessReader): Read {
  let total = 0;
  return async (offset, length) => {
    total += length;
    if (total > READ_LIMIT || offset + length > reader.size) {
      throw new UnreadableError();
    }
    const bytes = await reader.read(offset, length);
    if (bytes.length !== length) {
      throw new UnreadableError();
    }
    return bytes;
  };
}

async function headerAt(
  read: Read,
  { offset, size }: { readonly offset: number; readonly size: number },
): Promise<ElementHeader & { readonly start: number }> {
  if (offset >= size) {
    throw new UnreadableError();
  }
  const header = parseHeader(await read(offset, Math.min(HEADER_LENGTH, size - offset)), 0);
  return { ...header, start: offset + header.length };
}

/** Checks the EBML header and returns where the segment's content begins and ends. */
async function findSegment(read: Read, size: number): Promise<{ start: number; end: number }> {
  const ebml = await headerAt(read, { offset: 0, size });
  if (ebml.id !== ID.ebml || ebml.size === null) {
    throw new UnreadableError();
  }
  const fields = children(await read(ebml.start, ebml.size));
  const docType = readString(fields.find((element) => element.id === ID.docType)?.data);
  if (docType !== null && docType !== "matroska" && docType !== "webm") {
    throw new UnreadableError();
  }
  let offset = ebml.start + ebml.size;
  for (let count = 0; count < MAX_TOP_LEVEL; count += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each element's size gives the next offset
    const element = await headerAt(read, { offset, size });
    if (element.id === ID.segment) {
      const end = element.size === null ? size : Math.min(size, element.start + element.size);
      return { start: element.start, end };
    }
    if (element.size === null) {
      break;
    }
    offset = element.start + element.size;
  }
  throw new UnreadableError();
}

/** Where a seek head says the track list and further seek heads are, from the segment's start. */
function seekTargets(seekHead: Uint8Array): number[] {
  return children(seekHead)
    .filter((element) => element.id === ID.seek)
    .flatMap((seek) => {
      const fields = new Map(children(seek.data).map((element) => [element.id, element.data]));
      const id = readUint(fields.get(ID.seekId), 0);
      const position = fields.get(ID.seekPosition);
      return (id === ID.tracks || id === ID.seekHead) && position !== undefined
        ? [readUint(position, 0)]
        : [];
    });
}

async function findTracks(read: Read, size: number): Promise<Uint8Array> {
  const segment = await findSegment(read, size);
  const targets: number[] = [];
  const visited = new Set<number>();

  /** The track list at this offset, or null after noting what a seek head points to. */
  async function inspect(
    offset: number,
  ): Promise<{ tracks: Uint8Array | null; next: number | null }> {
    visited.add(offset);
    const element = await headerAt(read, { offset, size: segment.end });
    const next = element.size === null ? null : element.start + element.size;
    if (element.id === ID.cluster) {
      return { tracks: null, next: null };
    }
    if (element.id !== ID.tracks && element.id !== ID.seekHead) {
      return { tracks: null, next };
    }
    if (element.size === null) {
      throw new UnreadableError();
    }
    const data = await read(element.start, element.size);
    if (element.id === ID.tracks) {
      return { tracks: data, next };
    }
    targets.push(...seekTargets(data).map((position) => segment.start + position));
    return { tracks: null, next };
  }

  // The elements in front of the first cluster, then whatever the seek heads name.
  let offset: number | null = segment.start;
  for (let count = 0; offset !== null && offset < segment.end; count += 1) {
    if (count === MAX_TOP_LEVEL) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- each element's size gives the next offset
    const { tracks, next } = await inspect(offset);
    if (tracks !== null) {
      return tracks;
    }
    offset = next;
  }
  for (let index = 0; index < targets.length && index < MAX_SEEKS; index += 1) {
    const target = targets[index] ?? segment.end;
    if (visited.has(target)) {
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- a seek head may add further targets
    const { tracks } = await inspect(target);
    if (tracks !== null) {
      return tracks;
    }
  }
  throw new UnreadableError();
}

/**
 * The fields of the enabled tracks of one type, or null when the content is not
 * readable as Matroska. Errors from the reader itself are passed on.
 */
async function readTracks(
  reader: RandomAccessReader,
  type: number,
): Promise<readonly Fields[] | null> {
  try {
    const tracks = await findTracks(limitedRead(reader), reader.size);
    return children(tracks)
      .filter((element) => element.id === ID.trackEntry)
      .map((entry) => new Map(children(entry.data).map(({ id, data }) => [id, data])))
      .filter(
        (fields) =>
          readUint(fields.get(ID.trackType), 0) === type &&
          readUint(fields.get(ID.flagEnabled), 1) !== 0,
      );
  } catch (error) {
    if (error instanceof UnreadableError) {
      return null;
    }
    throw error;
  }
}

/** The enabled subtitle tracks; null when the content is not readable as Matroska. */
export async function readSubtitleTracks(
  reader: RandomAccessReader,
): Promise<EmbeddedSubtitle[] | null> {
  const tracks = await readTracks(reader, SUBTITLE_TRACK);
  return tracks?.map((fields) => toSubtitle(fields)) ?? null;
}

/**
 * The languages of the enabled audio tracks, commentary left out; null stands
 * for a track of unknown language, or for content not readable as Matroska.
 */
export async function readAudioLanguages(
  reader: RandomAccessReader,
): Promise<readonly (string | null)[] | null> {
  const tracks = await readTracks(reader, AUDIO_TRACK);
  return tracks === null ? null : audioLanguages(tracks);
}

/** Opens a file for positioned reads and closes it after `use`. */
export async function withFileReader<T>(
  path: string,
  use: (reader: RandomAccessReader) => Promise<T>,
): Promise<T> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    return await use({
      size,
      read: async (offset, length) => {
        const buffer = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          // oxlint-disable-next-line no-await-in-loop -- a read may return only part of the range
          const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
          if (bytesRead === 0) {
            break;
          }
          filled += bytesRead;
        }
        return buffer.subarray(0, filled);
      },
    });
  } finally {
    await handle.close();
  }
}

export async function readSubtitleTracksFromFile(path: string): Promise<EmbeddedSubtitle[] | null> {
  const tracks = await withFileReader(path, readSubtitleTracks);
  return tracks;
}
