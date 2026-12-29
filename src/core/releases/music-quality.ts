import type { Quality } from "./types";

/** What holds the same sound as FLAC does. */
const LIKE_FLAC = ["ALAC", "WavPack", "APE", "WAV"];

function lossless(depth: string): readonly string[] {
  return ["FLAC", ...LIKE_FLAC].map((format) => `${format} ${depth}`);
}

const NAMES = [
  ...lossless("24bit"),
  ...lossless("16bit"),
  "Vorbis 500",
  "MP3 320",
  "MP3 V0",
  "AAC 320",
  "MP3 256",
  "MP3 V2",
  "MP3 224",
  "MP3 192",
  "MP3 VBR",
  "AAC 256",
  "AAC VBR",
  "Opus 192",
  "Opus 160",
  "Vorbis 320",
  "Vorbis 256",
  "Vorbis 224",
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
  "MP3 112",
  "WMA 320",
  "WMA 192",
  "WMA 128",
  "MP3 96",
  "AAC 96",
  "MP3 80",
  "MP3 64",
  "MP3 56",
  "MP3 48",
  "MP3 40",
  "MP3 32",
  "MP3 24",
  "MP3 16",
  "MP3 8",
  // A name that gives the format only.
  "MP3 Unstated",
  "AAC Unstated",
  "Opus Unstated",
  "Vorbis Unstated",
  "WMA Unstated",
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

/** What a lossless quality counts as in a profile that does not list it; null for any other. */
export function asFlac({ resolution, source }: Quality): Quality | null {
  return LIKE_FLAC.includes(resolution) ? { resolution: "FLAC", source } : null;
}

export interface MeasuredAudio {
  readonly codec: string;
  /** Of the file name, without the dot. It tells formats apart that hold plain samples. */
  readonly extension?: string;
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

const LOSSLESS: readonly (readonly [RegExp, string])[] = [
  [/flac/iu, "FLAC"],
  [/alac/iu, "ALAC"],
  [/monkey|\bape$/iu, "APE"],
  [/wavpack|\bwv$/iu, "WavPack"],
  [/pcm|\bwav$/iu, "WAV"],
];

/** Steps that a rate has to meet closely; a rate between two steps goes to the common ones. */
const EXACT_STEPS = new Set(["MP3 112", "MP3 80", "Vorbis 224", "Vorbis 500"]);
const CLOSE_KBPS = 2;

function losslessQualityOf({
  codec,
  extension = "",
  bitsPerSample,
}: MeasuredAudio): Quality | null {
  const depth = (bitsPerSample ?? 16) > 16 ? "24bit" : "16bit";
  const format = LOSSLESS.find(([pattern]) => pattern.test(`${codec} ${extension}`))?.[1];
  return parseMusicQuality(`${format ?? "FLAC"} ${depth}`);
}

function isStepFor({ resolution, source }: Quality, rate: number): boolean {
  const close = Math.abs(Number(source) - rate) <= CLOSE_KBPS;
  return /^\d+$/u.test(source) && (close || !EXACT_STEPS.has(`${resolution} ${source}`));
}

export function musicQualityOf(file: MeasuredAudio): Quality | null {
  if (file.lossless) {
    return losslessQualityOf(file);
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
    (quality) => quality.resolution === codec && isStepFor(quality, rate),
  );
  const [nearest] = steps.toSorted(
    (left, right) => Math.abs(Number(left.source) - rate) - Math.abs(Number(right.source) - rate),
  );
  return nearest ?? null;
}
