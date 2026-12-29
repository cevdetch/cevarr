import { languageName } from "../languages";
import { readReleaseAudio } from "./release-audio";
import type { ReleaseAudio } from "./release-audio";
import type { ParsedRelease, Quality } from "./types";
import { impliedResolution, PRE_RELEASE_SOURCES, videoSourceOf } from "./video-source";

/** Surest first: "UHD.BluRay.1080p" is the smaller copy of a UHD disc. */
const RESOLUTION_PATTERNS: readonly (readonly [RegExp, string | null])[] = [
  [/(?:\b|4kto)(?<resolution>2160p|1080p|1080i|720p|576p|480p)\b/iu, null],
  // A cropped picture keeps its width.
  [/\b3840x\d{3,4}\b/iu, "2160p"],
  [/\b1920x\d{3,4}\b/iu, "1080p"],
  [/\b1280x\d{3,4}\b/iu, "720p"],
  [/\b(?:720|768|1024)x576\b/iu, "576p"],
  [/\b(?:640|720|848|852|854)x480\b/iu, "480p"],
  [/\b(?:4k|uhd)\b/iu, "2160p"],
  [/\b1080\b/u, "1080p"],
  [/\b720\b/u, "720p"],
  [/\b576\b/u, "576p"],
  [/\b480\b/u, "480p"],
];

const CODEC_PATTERNS: [RegExp, string][] = [
  [/\bav1\b/iu, "AV1"],
  [/\bhevc\b|\bh.?265\b|\bx265\b/iu, "HEVC"],
  [/\bh.?264\b|\bx264\b/iu, "H.264"],
  [/\bxvid\b/iu, "XviD"],
  [/\bdivx\b/iu, "DivX"],
];

const HDR_PATTERNS: [RegExp, string][] = [
  [/\bdolby.?vision\b|\bdovi\b|\bdv\b/iu, "Dolby Vision"],
  [/\bhdr10(?:\+|p\b|[ ._-]?plus\b)/iu, "HDR10+"],
  [/\bhdr10\b/iu, "HDR10"],
  [/\bhdr\b/iu, "HDR"],
  [/\bsdr\b/iu, "SDR"],
];

/** What a release name can say about its codec and its HDR format. */
export const VIDEO_CODECS: readonly string[] = CODEC_PATTERNS.map(([, name]) => name);
export const HDR_FORMATS: readonly string[] = HDR_PATTERNS.map(([, name]) => name);

const SPOKEN_PATTERNS: [RegExp, string][] = [
  [/\bsubs?\b/iu, "Subbed"],
  [/\bdub\b/iu, "Dubbed"],
];

const YEAR_PATTERN = /(?:\(|\[|\b)(?<year>\d{4})(?:\)|\]|\b)/u;

const SEASON_EPISODE_PATTERNS: [RegExp, "seasonEpisode" | "seasonOnly"][] = [
  [/\bS(?<season>\d{1,3})E(?<episode>\d{1,4})\b/iu, "seasonEpisode"],
  [/\b(?!\d{3}x\d{3}\b)(?<season>\d{1,3})x(?<episode>\d{1,3})\b/iu, "seasonEpisode"],
  [/\bSeason\s*(?<season>\d{1,3})\b/iu, "seasonOnly"],
  [/\bS(?<season>\d{1,3})\b/iu, "seasonOnly"],
];

function firstMatch(patterns: [RegExp, string][], input: string): string | null {
  for (const [pattern, value] of patterns) {
    if (pattern.test(input)) {
      return value;
    }
  }
  return null;
}

function languageLabel(title: string, { languages, multi }: ReleaseAudio): string | null {
  const [first] = languages;
  if (first === undefined || /\bmulti\b/iu.test(title)) {
    if (multi) {
      return "MULTI";
    }
    return firstMatch(SPOKEN_PATTERNS, title);
  }
  return languageName(first);
}

function resolutionOf(title: string): string | null {
  for (const [pattern, resolution] of RESOLUTION_PATTERNS) {
    const found = pattern.exec(title);
    if (found !== null) {
      return resolution ?? found.groups?.resolution?.toLowerCase() ?? null;
    }
  }
  return null;
}

/** "-GROUP" at the end, unless the hyphen belongs to a word such as WEB-DL, DTS-HD or Dual-Audio. */
const GROUP_AT_END =
  /(?<!\b(?:web|blu|dts|h|x))(?!(?<=\b(?:dual|multi))-(?:audio|subs?)\b)-(?<group>[A-Za-z0-9]+)(?=\s*[([]|$)/giu;
/** "[Group] Title", as anime is named. */
const GROUP_IN_FRONT = /^\s*\[(?<group>[\p{L}\p{N}][^[\]]*)\]\s*[^\s[]/u;
const SITE = /^www\b|\.[a-z]{2,4}$/iu;

function releaseGroupOf(title: string): string | null {
  // In front of a bracket it can also be the end of a title, as in "Spider-Man (2002)".
  const last = [...title.matchAll(GROUP_AT_END)].findLast(({ 0: { length }, index }) => {
    const before = title.slice(0, index);
    return (
      index + length === title.length ||
      resolutionOf(before) !== null ||
      videoSourceOf(before) !== null ||
      firstMatch(CODEC_PATTERNS, before) !== null
    );
  })?.groups?.group;
  // A year, or the end of a range such as "S01-S05" or "01-12".
  if (last !== undefined && !/^[SE]?\d+$/iu.test(last)) {
    return last;
  }
  const first = GROUP_IN_FRONT.exec(title)?.groups?.group?.trim();
  return first === undefined || SITE.test(first) || resolutionOf(first) !== null ? null : first;
}

export function parseRelease(title: string): ParsedRelease {
  const resolution = resolutionOf(title);

  const source = videoSourceOf(title);

  const codec = firstMatch(CODEC_PATTERNS, title);

  const hdr = firstMatch(HDR_PATTERNS, title);

  const audio = readReleaseAudio(title);

  const releaseGroup = releaseGroupOf(title);

  let season: number | null = null;
  let episode: number | null = null;
  for (const [pattern, kind] of SEASON_EPISODE_PATTERNS) {
    const match = pattern.exec(title);
    if (match === null) {
      continue;
    }
    const groups = match.groups ?? {};
    if (kind === "seasonEpisode") {
      season = groups.season === undefined ? null : Number(groups.season);
      episode = groups.episode === undefined ? null : Number(groups.episode);
    } else {
      season = groups.season === undefined ? null : Number(groups.season);
    }
    break;
  }

  const yearMatch = YEAR_PATTERN.exec(title);
  const year = yearMatch?.groups?.year === undefined ? null : Number(yearMatch.groups.year);

  const proper = /\bproper\b/iu.test(title);
  const repack = /\brepack\b/iu.test(title);

  return {
    title,
    resolution,
    source,
    codec,
    hdr,
    language: languageLabel(title, audio),
    audio,
    releaseGroup,
    season,
    episode,
    year,
    proper,
    repack,
  };
}

/** "S01-S05" and the like: more than one season. */
const SEASON_RANGE = /\bS\d{1,3}[ ._]?-[ ._]?S?\d{1,3}\b/iu;

const SEASON_SPAN =
  /(?<![\p{L}\d])(?:S|Seasons?[ ._-]*)(?<first>\d{1,3})[ ._]?(?:-|to)[ ._]?(?:S|Season[ ._]*)?(?<last>\d{1,3})(?![\p{L}\d])/iu;

/** The first and last season of a name such as "S01-S05"; null without a span. */
export function seasonSpan(name: string): readonly [number, number] | null {
  const found = SEASON_SPAN.exec(name);
  if (found === null) {
    return null;
  }
  const [first, last] = [Number(found.groups?.first), Number(found.groups?.last)];
  return [Math.min(first, last), Math.max(first, last)];
}

/**
 * SxxEyy, with any further episodes of a multi-episode name. Four digits behind a
 * hyphen count only after four others: in "S01E05-2020" they are a year.
 */
const EPISODE_NAME =
  /(?<![\p{L}\d])S(?<season>\d{1,3})[ ._]?E(?<first>\d{1,4})(?<rest>(?:[ ._-]?E\d{1,4}|-(?:\d{1,3}x)?\d{1,3}(?![\dpi])|(?<=\d{4})-\d{4}(?![\dpi]))*)(?!\d)/giu;
/** The NxNN form, read only when a name has no SxxEyy. */
const CROSS_NAME =
  /(?<![\p{L}\d])(?!\d{3}x\d{3}(?!\d))(?<season>\d{1,3})x(?<first>\d{1,3})(?<rest>(?:[ ._-]?E\d{1,3}|-(?:\d{1,3}x)?\d{1,3}(?![\dpi]))*)(?!\d)/giu;

export interface NamedEpisodes {
  readonly season: number;
  /** Empty when only the season is named. */
  readonly episodes: readonly number[];
}

/** The season and episodes a release or file name covers; null when unclear. */
export function namedEpisodes(name: string): NamedEpisodes | null {
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  const tokens = [...name.matchAll(EPISODE_NAME)];
  for (const match of tokens.length > 0 ? tokens : name.matchAll(CROSS_NAME)) {
    const { season, first, rest = "" } = match.groups ?? {};
    seasons.add(Number(season));
    const numbers = [
      Number(first),
      ...[...rest.replaceAll(/\d{1,3}x/giu, "").matchAll(/\d+/gu)].map((found) => Number(found[0])),
    ];
    // A hyphen marks a range: every episode between its ends is covered.
    if (rest.includes("-")) {
      for (let number = Math.min(...numbers); number <= Math.max(...numbers); number += 1) {
        episodes.add(number);
      }
    }
    for (const number of numbers) {
      episodes.add(number);
    }
  }
  if (seasons.size === 0) {
    const { season, episode } = parseRelease(name);
    return season === null || episode !== null || SEASON_RANGE.test(name) ? null : { season, episodes: [] };
  }
  const [season] = seasons;
  return seasons.size > 1 || season === undefined ? null : { season, episodes: [...episodes] };
}

/** Stands in for the resolution of what was copied before the film was for sale. */
export const PRE_RELEASE = "Pre-release";
/** The source of a video whose name gives only a resolution. */
export const UNSTATED = "Unstated";

/** The quality a name gives; null when it leaves out a part that cannot be told from the rest. */
export function qualityOf({ title, resolution, source }: ParsedRelease): Quality | null {
  if (source === null) {
    return null;
  }
  if (PRE_RELEASE_SOURCES.includes(source)) {
    return { resolution: PRE_RELEASE, source };
  }
  const stated = resolution ?? impliedResolution(title, source);
  if (stated === null) {
    return null;
  }
  const lines = stated === "1080i" ? "1080p" : stated;
  return {
    resolution: lines,
    // Digital television in high definition goes by one name.
    source: source === "SDTV" && /^(?:720|1080|2160)p$/u.test(lines) ? "HDTV" : source,
  };
}

/**
 * The quality to judge a video release by. Television and web copies without a
 * resolution are of standard definition by custom, and a missing source is
 * called that.
 */
export function videoReleaseQuality(parsed: ParsedRelease): Quality | null {
  const known = qualityOf(parsed);
  if (known !== null) {
    return known;
  }
  const { resolution, source } = parsed;
  if (resolution !== null) {
    return { resolution, source: UNSTATED };
  }
  if (source === "HDTV") {
    return { resolution: "480p", source: "SDTV" };
  }
  return source?.startsWith("WEB") === true ? { resolution: "480p", source } : null;
}

export function qualityKey(quality: { readonly resolution: string; readonly source: string }): string {
  return `${quality.resolution} ${quality.source}`.toLowerCase();
}

export function parseQuality(input: string): Quality | null {
  const match = /^(?<resolution>\d{3,4}p|Pre-release)\s+(?<source>.+)$/u.exec(input);
  if (match?.groups === undefined) {
    return null;
  }
  return {
    resolution: match.groups.resolution ?? "",
    source: match.groups.source ?? "",
  };
}
