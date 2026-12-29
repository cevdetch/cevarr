import { UNMARKED } from "./release-audio";
import { decodeEntities, isYear, tokenize } from "./music-tokens";
import type { Token } from "./music-tokens";
import { UNSTATED } from "./parser";
import type { ParsedRelease } from "./types";

// A block that is only a year names the release. Failing that the earliest
// year is taken, since the later ones belong to reissues.
function releaseYear(tokens: readonly Token[]): number | null {
  const years = tokens.filter((token) => isYear(token.text));
  const alone = years.find(
    (year) =>
      year.bracketed &&
      tokens.filter((token) => token.bracketed && token.block === year.block).length === 1,
  );
  if (alone !== undefined) {
    return Number(alone.text);
  }
  return years.length === 0 ? null : Math.min(...years.map((year) => Number(year.text)));
}

// "ape", "opus", "wav" and "wv" are also words, so they count only when written as a
// format: in capitals or inside brackets.
const CODECS: readonly (readonly [RegExp, string])[] = [
  [/\b(?:web)?flac\b/iu, "FLAC"],
  [/\balac\b/iu, "ALAC"],
  [/\bAPE\b|[[({][^\])}]*\b[Aa]pe\b/u, "APE"],
  [/\bwavpack\b|\bWV\b/iu, "WavPack"],
  [/\blossless\b/iu, "FLAC"],
  [/\bmp3\b/iu, "MP3"],
  [/\bAAC\b|\bm4a\b/iu, "AAC"],
  [/\bOPUS\b|[[({][^\])}]*\bOpus\b|\bopus[ -]?\d{2,3}\b/u, "Opus"],
  [/\bvorbis\b|\bogg\b/iu, "Vorbis"],
  [/\bwma\b/iu, "WMA"],
  [/\bWAV\b|[[({][^\])}]*\b[Ww]av\b/u, "WAV"],
];

const LOSSLESS = new Set(["FLAC", "ALAC", "APE", "WavPack", "WAV"]);

const DEEP = [
  /(?<!\d)24[ -]?bits?(?![a-z])/iu,
  /\b(?:24b|tr24)\b/iu,
  /(?<![\d./]|\d-)24 ?[-/. ] ?(?:44(?:\.1)?|48|88(?:\.2)?|96|176(?:\.4)?|192)(?![\d]|[-/]\d)/u,
  /(?<!\d)(?:44\.1|48|88\.2|96|176\.4|192) ?khz[ /-]*24(?!\d)/iu,
];

const RATE = "(?<rate>320|256|224|192|160|128|112|96|80(?!s)|64)";
const BITRATES: readonly RegExp[] = [
  /(?<!\d)(?<rate>\d{2,3}) ?k(?:bps|bit|b)?(?![a-z])/iu,
  /(?<![\d.])(?<rate>8) ?kbps\b/iu,
  new RegExp(`(?:mp3|aac|m4a|opus|ogg|vorbis|wma|@)[ \\-@,[(]*${RATE}(?![\\d.])`, "iu"),
  new RegExp(`(?<![\\d.])${RATE}[ -]*(?:mp3|aac)\\b`, "iu"),
];

// A lone 320 at the end of the name or of a bracket means MP3 320.
const BARE_320 = /(?<![\d.])320(?=$|\s*[\])}]|-[a-z0-9]+[\])}])|[[({]320(?![\d.])/iu;

interface Format {
  readonly codec: string | null;
  readonly resolution: string | null;
  readonly source: string | null;
}

/** The bitrates that the quality settings of Vorbis aim for. */
const VORBIS_RATES: ReadonlyMap<string, string> = new Map([
  ["4", "128"],
  ["5", "160"],
  ["6", "192"],
  ["7", "224"],
  ["8", "256"],
  ["9", "320"],
  ["10", "500"],
]);

function gradeWithoutRate(text: string, codec: string): string {
  if (codec === "MP3" && /(?<![\d.])320(?![\d.])/u.test(text)) {
    return "320";
  }
  if (codec === "Vorbis") {
    const level = /\bq(?<level>\d{1,2})\b/iu.exec(text)?.groups?.level ?? "";
    return VORBIS_RATES.get(level) ?? UNSTATED;
  }
  return (codec === "MP3" || codec === "AAC") && /\bvbr\b/iu.test(text) ? "VBR" : UNSTATED;
}

function lossyGrade(text: string, codec: string): string {
  const preset = codec === "MP3" ? /\bv(?<level>[02])\b/iu.exec(text)?.groups?.level : undefined;
  if (preset !== undefined) {
    return `V${preset}`;
  }
  for (const pattern of BITRATES) {
    const rate = pattern.exec(text)?.groups?.rate;
    if (rate !== undefined) {
      return rate;
    }
  }
  return gradeWithoutRate(text, codec);
}

const HIGH_RESOLUTION = [/\bhi[ -]?res\b/iu, /(?<![\d.])(?:88\.2|96|176\.4|192) ?khz/iu];

// Lossy files have no bit depth, so a title naming only the depth or the sample
// rate is lossless, unless it also says 16 bit or gives a lossy rate.
function unnamedHighResolution(text: string): boolean {
  const lossy = /\d ?k(?:bps|bit)|\bv[02]\b/iu.test(text) || /(?<!\d)16 ?-?bits?\b/iu.test(text);
  return !lossy && [...DEEP, ...HIGH_RESOLUTION].some((pattern) => pattern.test(text));
}

function readFormat(title: string): Format {
  const text = title.replaceAll("_", " ");
  const named = CODECS.find(([pattern]) => pattern.test(text))?.[1];
  const implied =
    /\bv[02]\b.*\bvbr\b|\bvbr\b.*\bv[02]\b|(?<!\d)320 ?k(?:bps|bit|b)?(?![a-z])/iu.test(text) ||
    BARE_320.test(text);
  const codec = named ?? (implied ? "MP3" : null);
  if (codec === null) {
    return unnamedHighResolution(text)
      ? { codec, resolution: "FLAC", source: "24bit" }
      : { codec, resolution: null, source: null };
  }
  if (LOSSLESS.has(codec)) {
    const depth = DEEP.some((pattern) => pattern.test(text)) ? "24bit" : "16bit";
    return { codec, resolution: codec, source: depth };
  }
  return { codec, resolution: codec, source: lossyGrade(text, codec) };
}

function releaseGroup(title: string): string | null {
  const last = /(?<lead>\S*)-(?<group>[A-Za-z0-9]{2,})$/u.exec(title.trim())?.groups;
  if (last === undefined) {
    return null;
  }
  // Scene names have no spaces; elsewhere the group follows a closing bracket.
  const scene = !/\s/u.test(title.trim()) || /[\])}]$/u.test(last.lead ?? "");
  const group = last.group ?? "";
  return scene && !/^(?:\d+|flac|mp3|web|cd|vinyl)$/iu.test(group) ? group : null;
}

export function parseMusicRelease(title: string): ParsedRelease {
  const text = decodeEntities(title);
  const { codec, resolution, source } = readFormat(text);
  const tokens = tokenize(text);
  return {
    title,
    resolution,
    source,
    codec,
    hdr: null,
    language: null,
    audio: UNMARKED,
    releaseGroup: releaseGroup(text),
    season: null,
    episode: null,
    year: releaseYear(tokens),
    proper: tokens.some((token) => token.text === "proper"),
    repack: tokens.some((token) => token.text === "repack"),
  };
}
