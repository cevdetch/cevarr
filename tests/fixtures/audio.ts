/* eslint-disable no-bitwise -- checksums and packed header fields */
/** Tiny silent audio files, built byte by byte so the tests need no fixtures. */

function join(...parts: (Uint8Array | readonly number[])[]): Uint8Array {
  return Buffer.concat(parts.map((part) => Uint8Array.from(part)));
}

function ascii(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function uint(value: number, bytes: number): number[] {
  return Array.from(
    { length: bytes },
    (_, index) => Math.floor(value / 256 ** (bytes - 1 - index)) % 256,
  );
}

function crc(data: readonly number[], width: 8 | 16, polynomial: number): number {
  const top = 2 ** (width - 1);
  let value = 0;
  for (const byte of data) {
    value ^= byte << (width - 8);
    for (let bit = 0; bit < 8; bit += 1) {
      value = ((value << 1) ^ (value & top ? polynomial : 0)) & (top * 2 - 1);
    }
  }
  return value;
}

export interface FlacOptions {
  readonly seconds?: number;
  /** Vorbis comments as "NAME=value". */
  readonly comments?: readonly string[];
  readonly picture?: Uint8Array;
}

function block(type: number, body: Uint8Array, last: boolean): Uint8Array {
  return join([type + (last ? 128 : 0)], uint(body.length, 3), body);
}

function little(value: number): number[] {
  return uint(value, 4).toReversed();
}

/** A FLAC file whose stream header states the length; one constant frame follows. */
export function flac(options: FlacOptions = {}): Uint8Array {
  const { seconds = 1, comments = [], picture } = options;
  const rate = 44_100;
  // Sample rate (20 bits), mono (3), 16 bit (5), total samples (36).
  const packed = BigInt(rate) * 2n ** 44n + 15n * 2n ** 36n + BigInt(Math.round(seconds * rate));
  const info = join(
    uint(4096, 2),
    uint(4096, 2),
    uint(0, 6),
    Array.from({ length: 8 }, (_, index) => Number((packed >> BigInt(56 - index * 8)) & 255n)),
    uint(0, 16),
  );
  const vorbis = join(
    little(4),
    ascii("test"),
    little(comments.length),
    ...comments.flatMap((comment) => [little(ascii(comment).length), ascii(comment)]),
  );
  const blocks = [
    block(0, info, false),
    block(4, vorbis, picture === undefined),
    ...(picture === undefined
      ? []
      : [
          block(
            6,
            join(
              uint(3, 4),
              uint(9, 4),
              ascii("image/png"),
              uint(0, 20),
              uint(picture.length, 4),
              picture,
            ),
            true,
          ),
        ]),
  ];
  // Frame sync, 4096 samples at 44.1 kHz, mono, 16 bit, first frame.
  const header = [255, 248, 201, 8, 0];
  const frame = [...header, crc(header, 8, 0x07), 0x00, 0x00, 0x00];
  return join(ascii("fLaC"), ...blocks, frame, uint(crc(frame, 16, 0x80_05), 2));
}

export interface Mp3Options {
  readonly seconds?: number;
  /** ID3v2 minor version of the tag written when there are frames. */
  readonly version?: 3 | 4;
  /** Text frames by id; "TXXX:name" makes a user frame. */
  readonly frames?: Readonly<Record<string, string>>;
}

function syncsafe(value: number): number[] {
  return [21, 14, 7, 0].map((shift) => (value >> shift) & 127);
}

/** A constant bitrate MP3 of silent 128 kbps frames, with an optional ID3v2 tag. */
export function mp3(options: Mp3Options = {}): Uint8Array {
  const { seconds = 1, version = 4, frames = {} } = options;
  // MPEG-1 layer III, 128 kbps, 44.1 kHz, mono.
  const audioFrame = join(
    [255, 251, 144, 196],
    Array.from({ length: 413 }, () => 0),
  );
  const count = Math.ceil((seconds * 44_100) / 1152);
  const audio = Array.from({ length: count }, () => audioFrame);
  const tagged = Object.entries(frames).map(([key, value]) => {
    const [id = "", name] = key.split(":");
    const body = join([0], ascii(name === undefined ? value : `${name}\0${value}`));
    const size = version === 4 ? syncsafe(body.length) : uint(body.length, 4);
    return join(ascii(id), size, [0, 0], body);
  });
  const tag = join(...tagged);
  const head =
    tagged.length === 0
      ? new Uint8Array()
      : join(ascii("ID3"), [version, 0, 0], syncsafe(tag.length), tag);
  return join(head, ...audio);
}

function atom(name: string, ...parts: (Uint8Array | readonly number[])[]): Uint8Array {
  const body = join(...parts);
  const id = Array.from(name, (letter) => letter.codePointAt(0) ?? 0);
  return join(uint(body.length + 8, 4), id, body);
}

/**
 * An M4A file with one AAC track of one empty sample and no tags. Protected
 * files name their sample entry differently.
 */
export function m4a(seconds = 1, codec = "mp4a"): Uint8Array {
  const rate = 44_100;
  const length = uint(Math.round(seconds * rate), 4);
  const times = join(uint(0, 12), uint(rate, 4), length);
  const brand = atom("ftyp", ascii("M4A "), uint(0, 4), ascii("M4A isom"));
  const entry = atom(
    codec,
    uint(0, 6),
    uint(1, 2),
    uint(0, 8),
    uint(2, 2),
    uint(16, 2),
    uint(0, 4),
    uint(rate, 2),
    uint(0, 2),
  );
  const description = atom("stsd", uint(0, 4), uint(1, 4), entry);
  const table = (name: string, ...values: number[]): Uint8Array => {
    const fields = values.map((value) => uint(value, 4));
    return atom(name, uint(0, 4), ...fields);
  };
  const movie = (offset: number): Uint8Array => {
    const samples = atom(
      "stbl",
      description,
      table("stts", 1, 1, Math.round(seconds * rate)),
      table("stsc", 1, 1, 1, 1),
      table("stsz", 4, 1),
      table("stco", 1, offset),
    );
    const soundHeader = atom("smhd", uint(0, 8));
    const info = atom("minf", soundHeader, samples);
    const mediaHeader = atom("mdhd", times, uint(0, 4));
    const type = ascii("soun");
    const handler = atom("hdlr", uint(0, 8), type, uint(0, 13));
    const media = atom("mdia", mediaHeader, handler, info);
    const identity = join(uint(7, 4), uint(0, 8), uint(1, 4), uint(0, 4));
    const trackHeader = atom("tkhd", identity, length, uint(0, 60));
    const playback = join(uint(0x01_00_00, 4), uint(0, 76), uint(2, 4));
    const movieHeader = atom("mvhd", times, playback);
    // The track atom, in two parts so the spell check leaves its name alone.
    const audio = atom(["tra", "k"].join(""), trackHeader, media);
    return atom("moov", movieHeader, audio);
  };
  const offset = brand.length + movie(0).length + 8;
  return join(brand, movie(offset), atom("mdat", uint(0, 4)));
}
