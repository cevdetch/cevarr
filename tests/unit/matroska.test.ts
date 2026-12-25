import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  readAudioLanguages,
  readSubtitleTracks,
  readSubtitleTracksFromFile,
} from "../../src/core/matroska";
import type { RandomAccessReader } from "../../src/core/matroska";

const encoder = new TextEncoder();

function bigEndian(value: number): number[] {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return bytes.length === 0 ? [0] : bytes;
}

/** A size as an 8 byte variable size integer. */
function sizeOf(value: number): number[] {
  const bytes = bigEndian(value);
  return [1, ...Array.from({ length: 7 - bytes.length }, () => 0), ...bytes];
}

const UNKNOWN_SIZE = [1, 255, 255, 255, 255, 255, 255, 255];

function join(...parts: (Uint8Array | number[])[]): Uint8Array {
  const all: number[] = [];
  for (const part of parts) {
    for (const byte of part) {
      all.push(byte);
    }
  }
  return Uint8Array.from(all);
}

/** An 8 byte unsigned integer. */
function wide(value: number): Uint8Array {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, BigInt(value));
  return data;
}

function element(id: number, ...content: Uint8Array[]): Uint8Array {
  const data = join(...content);
  return join(bigEndian(id), sizeOf(data.length), data);
}

function uint(id: number, value: number): Uint8Array {
  return element(id, join(bigEndian(value)));
}

function text(id: number, value: string): Uint8Array {
  return element(id, encoder.encode(value));
}

const hex = (digits: string): number => Number.parseInt(digits, 16);
const EBML = hex("1A45DFA3");
const DOC_TYPE = hex("4282");
const SEGMENT = hex("18538067");
const CLUSTER = hex("1F43B675");
const SEEK_HEAD = hex("114D9B74");
const SEEK = hex("4DBB");
const SEEK_ID = hex("53AB");
const SEEK_POSITION = hex("53AC");
const TRACKS = hex("1654AE6B");
const TRACK_ENTRY = hex("AE");
const TRACK_TYPE = hex("83");
const CODEC_ID = hex("86");
const LANGUAGE = hex("22B59C");
const LANGUAGE_BCP47 = hex("22B59D");
const NAME = hex("536E");
const FLAG_FORCED = hex("55AA");
const FLAG_HEARING_IMPAIRED = hex("55AB");
const FLAG_COMMENTARY = hex("55AF");
const FLAG_ENABLED = hex("B9");
const VOID = hex("EC");

function header(docType = "matroska"): Uint8Array {
  return element(EBML, text(DOC_TYPE, docType));
}

function track(...fields: Uint8Array[]): Uint8Array {
  return element(TRACK_ENTRY, uint(TRACK_TYPE, 17), text(CODEC_ID, "S_TEXT/UTF8"), ...fields);
}

function file(...segmentContent: Uint8Array[]): Uint8Array {
  return join(header(), element(SEGMENT, ...segmentContent));
}

function trackList(...entries: Uint8Array[]): Uint8Array {
  return element(TRACKS, ...entries);
}

/** A file whose segment holds one track list. */
function trackFile(...entries: Uint8Array[]): Uint8Array {
  const tracks = trackList(...entries);
  return file(tracks);
}

function seekHead(id: number, position: number): Uint8Array {
  const seekPosition = element(SEEK_POSITION, wide(position));
  return element(SEEK_HEAD, element(SEEK, uint(SEEK_ID, id), seekPosition));
}

function reader(bytes: Uint8Array, size = bytes.length): RandomAccessReader {
  return { size, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

async function read(bytes: Uint8Array): ReturnType<typeof readSubtitleTracks> {
  return readSubtitleTracks(reader(bytes));
}

const english = { language: "en", variant: "normal", codec: "S_TEXT/UTF8", name: null } as const;

const video = element(TRACK_ENTRY, uint(TRACK_TYPE, 1), text(CODEC_ID, "V_MPEG4"));
const disabled = uint(FLAG_ENABLED, 0);
const oneTrack = trackList(track());
const complete = file(oneTrack);
const huge = join(bigEndian(TRACKS), [1, 255, 255, 255, 255, 255, 255, 0]);
const overLimit = join(bigEndian(TRACKS), sizeOf(5_000_000));
const unsized = join(bigEndian(TRACKS), UNKNOWN_SIZE);
const overrun = join([TRACK_ENTRY], sizeOf(99));
const zeros = new Uint8Array(4);

async function variants(...entries: Uint8Array[]): Promise<string[] | undefined> {
  const found = await read(trackFile(...entries));
  return found?.map((entry) => entry.variant);
}

function audio(...fields: Uint8Array[]): Uint8Array {
  return element(TRACK_ENTRY, uint(TRACK_TYPE, 2), text(CODEC_ID, "A_AAC"), ...fields);
}

describe("matroska audio languages", () => {
  test("names each language once, without its region", async () => {
    const content = trackFile(
      video,
      track(text(LANGUAGE, "spa")),
      audio(text(LANGUAGE, "fra")),
      audio(text(LANGUAGE_BCP47, "fr-CA")),
      audio(text(LANGUAGE, "eng")),
    );
    expect(await readAudioLanguages(reader(content))).toEqual(["fr", "en"]);
  });

  test("leaves out commentary and disabled tracks", async () => {
    const german = text(LANGUAGE, "ger");
    const content = trackFile(
      audio(text(LANGUAGE, "jpn")),
      audio(german, uint(FLAG_COMMENTARY, 1)),
      audio(german, text(NAME, "Director's Commentary")),
      audio(german, disabled),
    );
    expect(await readAudioLanguages(reader(content))).toEqual(["ja"]);
  });

  test("does not take a track without a language for English", async () => {
    const undetermined = text(LANGUAGE, "und");
    const content = trackFile(audio(), audio(undetermined));
    expect(await readAudioLanguages(reader(content))).toEqual([null]);
  });

  test("is null for anything else", async () => {
    const empty = reader(zeros);
    expect(await readAudioLanguages(empty)).toBeNull();
  });
});

describe("matroska subtitle tracks", () => {
  test("lists enabled subtitle tracks and skips the others", async () => {
    const content = trackFile(video, track(), track(disabled));
    expect(await read(content)).toEqual([english]);
  });

  test("reads the forced and hearing impaired flags and names", async () => {
    const forced = uint(FLAG_FORCED, 1);
    const impaired = uint(FLAG_HEARING_IMPAIRED, 1);
    const names = ["English (SDH)", "CC", "Forced", "Accent"].map((name) => text(NAME, name));
    const entries = [forced, impaired, ...names].map((field) => track(field));
    expect(await variants(...entries)).toEqual(["forced", "sdh", "sdh", "sdh", "forced", "normal"]);
  });

  test("prefers the BCP 47 language and defaults to English", async () => {
    const portuguese = [text(LANGUAGE, "por"), text(LANGUAGE_BCP47, "pt-BR")];
    const padded = text(LANGUAGE, "ger\0\0");
    const undetermined = text(LANGUAGE, "und");
    const content = trackFile(track(...portuguese), track(padded), track(undetermined), track());
    const found = await read(content);
    expect(found?.map((entry) => entry.language)).toEqual(["pt-br", "de", null, "en"]);
  });

  test("handles a segment and a cluster of unknown size", async () => {
    const cluster = join(bigEndian(CLUSTER), UNKNOWN_SIZE);
    const segment = join(bigEndian(SEGMENT), UNKNOWN_SIZE, oneTrack, cluster);
    const webm = header("webm");
    expect(await read(join(webm, segment))).toEqual([english]);
  });

  test("follows a seek head to tracks behind the clusters", async () => {
    const cluster = element(CLUSTER, new Uint8Array(32));
    const headLength = seekHead(TRACKS, 0).length;
    const head = seekHead(TRACKS, headLength + cluster.length);
    expect(await read(file(head, cluster, oneTrack))).toEqual([english]);
  });

  test("follows a seek head to a further seek head", async () => {
    const cluster = element(CLUSTER, new Uint8Array(32));
    const headLength = seekHead(SEEK_HEAD, 0).length;
    const tracksAt = headLength + cluster.length;
    const first = seekHead(SEEK_HEAD, tracksAt + oneTrack.length);
    const second = seekHead(TRACKS, tracksAt);
    expect(await read(file(first, cluster, oneTrack, second))).toEqual([english]);
  });

  test("returns an empty list for a track list without subtitles", async () => {
    expect(await read(trackFile())).toEqual([]);
  });

  test("reads little of a large file", async () => {
    let total = 0;
    const cluster = element(CLUSTER);
    const source = reader(file(oneTrack, cluster));
    await readSubtitleTracks({
      size: 2 ** 40,
      read: async (offset, length) => {
        total += length;
        return source.read(offset, length);
      },
    });
    expect(total).toBeLessThan(1024);
  });

  const cluster = element(CLUSTER);
  const otherType = join(header("other"), element(SEGMENT, oneTrack));
  test.each([
    ["not Matroska", encoder.encode("RIFF....AVI LIST")],
    ["an empty file", new Uint8Array()],
    ["another document type", otherType],
    ["no track list", file(cluster)],
    ["a truncated file", complete.slice(0, -5)],
    ["a huge size", file(huge)],
    ["a size over the limit", file(overLimit)],
    ["a track list of unknown size", file(unsized)],
    ["a child beyond its parent", trackFile(overrun)],
    ["a zero length byte", trackFile(zeros)],
    ["a seek head pointing outside", file(seekHead(TRACKS, 10_000))],
    ["a seek head pointing at itself", file(seekHead(SEEK_HEAD, 0))],
  ])("is not readable: %s", async (_name, bytes) => {
    expect(await read(bytes)).toBeNull();
  });

  test("is not readable when a track list exceeds the read limit", async () => {
    const filler = element(VOID, new Uint8Array(4 * 1024 * 1024));
    expect(await read(trackFile(filler))).toBeNull();
  });

  test("is not readable when the file is shorter than announced", async () => {
    const short = reader(complete.slice(0, 40), complete.length);
    expect(await readSubtitleTracks(short)).toBeNull();
  });

  test("passes reader errors on", async () => {
    const failing = readSubtitleTracks({
      size: 100,
      read: async () => {
        throw new Error("disk gone");
      },
    });
    await expect(failing).rejects.toThrow("disk gone");
  });

  test("reads from a path", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "cevarr-mkv-"));
    try {
      const videoPath = path.join(folder, "video.mkv");
      await writeFile(videoPath, complete);
      expect(await readSubtitleTracksFromFile(videoPath)).toEqual([english]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
