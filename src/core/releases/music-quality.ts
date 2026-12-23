import type { Quality } from "./types";

const NAMES = [
  "FLAC 24bit",
  "FLAC 16bit",
  "MP3 320",
  "MP3 V0",
  "AAC 320",
  "MP3 256",
  "MP3 V2",
  "MP3 224",
  "MP3 192",
  "AAC 256",
  "Opus 192",
  "Opus 160",
  "Vorbis 320",
  "Vorbis 256",
  "AAC 192",
  "Vorbis 192",
  "MP3 160",
  "Opus 128",
  "AAC 160",
  "Vorbis 160",
  "MP3 128",
  "AAC 128",
  "Vorbis 128",
  "Opus 96",
  "WMA 320",
  "WMA 192",
  "WMA 128",
  "MP3 96",
  "AAC 96",
];

/** Best first; what a music profile can offer. */
export const MUSIC_QUALITIES: readonly Quality[] = NAMES.map((name) => {
  const [resolution = "", source = ""] = name.split(" ");
  return { resolution, source };
});

export function parseMusicQuality(input: string): Quality | null {
  const wanted = input.trim().toLowerCase();
  const found = MUSIC_QUALITIES.find(
    (quality) => `${quality.resolution} ${quality.source}`.toLowerCase() === wanted,
  );
  return found ?? null;
}

export interface MeasuredAudio {
  readonly codec: string;
  readonly lossless: boolean;
  readonly bitsPerSample: number | null;
  readonly bitrateKbps: number | null;
  readonly variable: boolean;
}

const LOSSY: readonly (readonly [RegExp, string])[] = [
  [/mp3|mpeg.*layer ?(?:3|iii)/iu, "MP3"],
  [/aac|mp4a/iu, "AAC"],
  [/opus/iu, "Opus"],
  [/vorbis|ogg/iu, "Vorbis"],
  [/wma/iu, "WMA"],
];

export function musicQualityOf(file: MeasuredAudio): Quality | null {
  if (file.lossless) {
    const depth = (file.bitsPerSample ?? 16) > 16 ? "24bit" : "16bit";
    return parseMusicQuality(`FLAC ${depth}`);
  }
  const codec = LOSSY.find(([pattern]) => pattern.test(file.codec))?.[1];
  const rate = file.bitrateKbps;
  if (codec === undefined || rate === null || rate <= 0) {
    return null;
  }
  // Variable MP3 averages move with the music; these bands hold V0 and V2.
  if (codec === "MP3" && file.variable && rate >= 170 && rate < 280) {
    return parseMusicQuality(rate >= 220 ? "MP3 V0" : "MP3 V2");
  }
  const steps = MUSIC_QUALITIES.filter(
    (quality) => quality.resolution === codec && /^\d+$/u.test(quality.source),
  );
  const [nearest] = steps.toSorted(
    (left, right) => Math.abs(Number(left.source) - rate) - Math.abs(Number(right.source) - rate),
  );
  return nearest ?? null;
}
