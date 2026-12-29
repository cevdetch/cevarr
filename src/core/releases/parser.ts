import { languageName } from "../languages";
import { readReleaseAudio } from "./release-audio";
import type { ReleaseAudio } from "./release-audio";
import type { ParsedRelease, Quality } from "./types";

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

const SOURCE_PATTERNS: [RegExp, string][] = [
  [/\bremux\b/iu, "REMUX"],
  [/\bbluray\b|\bblu.?ray\b|\bbdremux\b|\bbrrip\b|\bbdrip\b/iu, "BluRay"],
  [/\bweb-?dl\b/iu, "WEB-DL"],
  [/\bweb-?rip\b/iu, "WEB-Rip"],
  [/\bwebrip\b/iu, "WEB-Rip"],
  [/\bweb\b/iu, "WEB"],
  [/\bhdtv\b/iu, "HDTV"],
  [/\bdvdr?ip\b/iu, "DVDRip"],
  [/\bdvdrip\b/iu, "DVDRip"],
  [/\bdvd\b/iu, "DVD"],
  [/\bhdtvrip\b/iu, "HDTV-Rip"],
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

const SPOKEN_PATTERNS: [RegExp, string][] = [
  [/\bsubs?\b/iu, "Subbed"],
  [/\bdub\b/iu, "Dubbed"],
];

const YEAR_PATTERN = /(?:\(|\[|\b)(?<year>\d{4})(?:\)|\]|\b)/u;

const SEASON_EPISODE_PATTERNS: [RegExp, "seasonEpisode" | "seasonOnly"][] = [
  [/\bS(?<season>\d{1,3})E(?<episode>\d{1,3})\b/iu, "seasonEpisode"],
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

function normalizeSource(source: string): string {
  const normalized = source
    .replaceAll("-", "")
    .replaceAll("_", "")
    .replaceAll(" ", "")
    .toLowerCase();
  if (normalized === "webdl") {
    return "WEB-DL";
  }
  return source;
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

/** "-GROUP" at the end, unless the hyphen belongs to a word such as WEB-DL or DTS-HD. */
const GROUP_AT_END = /(?<!\b(?:web|blu|dts|h|x))-(?<group>[A-Za-z0-9]+)(?:\s*\(|\[\s*|$)/iu;
/** "[Group] Title", as anime is named. */
const GROUP_IN_FRONT = /^\s*\[(?<group>[\p{L}\p{N}][^[\]]*)\]\s*[^\s[]/u;
const SITE = /^www\b|\.[a-z]{2,4}$/iu;

function releaseGroupOf(title: string): string | null {
  const last = GROUP_AT_END.exec(title)?.groups?.group;
  // A year, or the end of a range such as "S01-S05" or "01-12".
  if (last !== undefined && !/^[SE]?\d+$/iu.test(last)) {
    return last;
  }
  const first = GROUP_IN_FRONT.exec(title)?.groups?.group?.trim();
  return first === undefined || SITE.test(first) || resolutionOf(first) !== null ? null : first;
}

export function parseRelease(title: string): ParsedRelease {
  const resolution = resolutionOf(title);

  const sourceMatch = firstMatch(SOURCE_PATTERNS, title);
  const source = sourceMatch === null ? null : normalizeSource(sourceMatch);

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

/** SxxEyy, with any further episodes of a multi-episode name. */
const EPISODE_NAME =
  /(?<![\p{L}\d])S(?<season>\d{1,3})[ ._]?E(?<first>\d{1,3})(?<rest>(?:[ ._-]?E\d{1,3}|-(?:\d{1,3}x)?\d{1,3}(?![\dpi]))*)(?!\d)/giu;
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
    return season === null || episode !== null || SEASON_RANGE.test(name)
      ? null
      : { season, episodes: [] };
  }
  const [season] = seasons;
  return seasons.size > 1 || season === undefined ? null : { season, episodes: [...episodes] };
}

export function qualityOf(parsed: ParsedRelease): { resolution: string; source: string } | null {
  if (parsed.resolution === null || parsed.source === null) {
    return null;
  }
  return { resolution: parsed.resolution, source: parsed.source };
}

export function qualityKey(quality: {
  readonly resolution: string;
  readonly source: string;
}): string {
  return `${quality.resolution} ${quality.source}`.toLowerCase();
}

export function parseQuality(input: string): Quality | null {
  const match = /^(?<resolution>\d{3,4}p)\s+(?<source>.+)$/u.exec(input);
  if (match?.groups === undefined) {
    return null;
  }
  return {
    resolution: match.groups.resolution ?? "",
    source: match.groups.source ?? "",
  };
}
