import { isLibraryModule, libraryFor } from "../libraries";
import type { EpisodeRow, ItemRow, LibraryRepository } from "../library/repository";
import { leadNames, normalizeTitle, translateEpisode, withoutLeadingTags } from "./matcher";
import { namedEpisodes, parseRelease, seasonSpan } from "./parser";
import type { NamedEpisodes } from "./parser";

/**
 * Names that number episodes straight through, seasons aside: "Title - 1071".
 * A number alone says little, so it counts only right behind a title of the
 * series, and only in a library whose releases are named this way.
 */

/** A series whose releases may number its episodes straight through. */
export interface CountedSeries {
  /** Each with its normalized form, the own title first. */
  readonly titles: readonly { readonly title: string; readonly key: string }[];
  readonly year: number | null;
}

/** What a name says it holds; without a season the episodes are absolute numbers. */
export type NumberedEpisodes = NamedEpisodes | { readonly season: null; readonly episodes: readonly number[] };

/** Null in a library whose releases always give a season. */
export function countedSeries(
  { module, title, year }: { readonly module: string; readonly title: string; readonly year: number | null },
  otherTitles: readonly string[],
): CountedSeries | null {
  if (!isLibraryModule(module) || !libraryFor(module).absoluteNumbers) {
    return null;
  }
  const own = normalizeTitle(title);
  const others = new Map(otherTitles.toReversed().map((other) => [normalizeTitle(other), other]));
  others.delete(own);
  others.delete("");
  const keys = [own, ...others.keys()];
  // A title that goes on where another one ends is that of a later season, which counts from 1 again.
  const whole = [...others].filter(
    ([key, other]) =>
      !/\bseasons?\b/iu.test(other) && !keys.some((start) => start !== "" && start !== key && key.startsWith(start)),
  );
  return { titles: [{ title, key: own }, ...whole.map(([key, other]) => ({ title: other, key }))], year };
}

/** The same for a stored series, with every title it is known by. */
export function countedIn(library: Pick<LibraryRepository, "findTitles">, item: ItemRow): CountedSeries | null {
  return countedSeries(item, []) === null
    ? null
    : countedSeries(
        item,
        (library.findTitles([item.id]).get(item.id) ?? []).map(({ title }) => title),
      );
}

/** Nothing that makes the number part of a word, a fraction or a longer list. */
const END = String.raw`(?:\s?v\d)?(?![\p{L}\p{N}])(?!\.\d)(?!\s*[-~&+,]\s*\d{1,4}(?![\p{L}\p{N}]))`;
const WORD = String.raw`(?:E|EPS?|Episodes?)[ .]?`;

const RANGES: readonly RegExp[] = [
  String.raw`\s-\s+(?:${WORD})?(?<first>\d{1,4})(?:-|\s?~\s?)(?<last>\d{1,4})`,
  String.raw`\s*[(\[]\s*(?:${WORD})?(?<first>\d{1,4})\s?[-~]\s?(?<last>\d{1,4})`,
  String.raw`\s(?:${WORD}(?=\d)|(?=\d{2}))(?<first>\d{1,4})[-~](?<last>\d{1,4})`,
].map((pattern) => new RegExp(`${pattern}${END}`, "giu"));
const AFTER_DASH = new RegExp(String.raw`\s-\s+(?:${WORD})?(?<first>\d{1,4})${END}`, "giu");
/** With nothing in front, one digit is more likely the number of a sequel. */
const BARE = new RegExp(
  String.raw`(?:\s${WORD}(?=\d)|\s(?=\d{2})|\s*\[(?=\d{2,4}(?:v\d)?\]))(?<first>\d{1,4})${END}`,
  "giu",
);

const YEAR = /^(?:19|20)\d\d$/u;
const RESOLUTION = /^(?:480|576|720|1080|2160)$/u;
const STATED_RESOLUTION = /\b(?:\d{3,4}[pi]|\d{3,4}x\d{3,4}|4k)\b/iu;
const SPECIAL = /^[^\p{L}\p{N}]*(?:OVA|OAD|SP|Specials?)(?![\p{L}])/iu;
/** Marks that tell a later season from the first, as in "Gintama'". */
const LAST_MARKS = /[!?'°*+]*$/u;

interface Reading {
  /** The part of the name before the numbers. */
  readonly lead: string;
  readonly key: string;
  readonly numbers: readonly number[];
}

/** A name with spaces between its words, without group tags in front and file type behind. */
function plain(name: string): string {
  const bare = withoutLeadingTags(name.replaceAll("_", " ")).replace(/\.[a-z][a-z\d]{1,3}$/iu, "");
  return /\s/u.test(bare.trim()) ? bare : bare.replaceAll(".", " ");
}

function numbersOf(found: RegExpExecArray, rest: string, dashed: boolean): readonly number[] {
  const { first = "", last } = found.groups ?? {};
  // A season behind the number makes it one of that season.
  if (YEAR.test(first) || parseRelease(rest).season !== null || /\bseasons?\b/iu.test(rest)) {
    return [];
  }
  if (last !== undefined) {
    const [from, to] = [Number(first), Number(last)];
    return from < to && !YEAR.test(last) ? Array.from({ length: to - from + 1 }, (_, index) => from + index) : [];
  }
  const isResolution = !dashed && RESOLUTION.test(first) && !STATED_RESOLUTION.test(rest);
  return isResolution || SPECIAL.test(rest) ? [] : [Number(first)];
}

/** Everything in a name that may be absolute numbers, ranges first. */
export function countedReadings(name: string): readonly Reading[] {
  const text = plain(name);
  return [...RANGES, AFTER_DASH, BARE].flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((found) => {
      const rest = text.slice(found.index + found[0].length);
      const numbers = numbersOf(found, rest, pattern === AFTER_DASH);
      const lead = text.slice(0, found.index);
      return numbers.length === 0 ? [] : [{ lead, key: normalizeTitle(lead), numbers }];
    }),
  );
}

function lastMarks(title: string): string {
  return LAST_MARKS.exec(title.replaceAll("’", "'").replace(/[\s\-([]+$/u, ""))?.[0] ?? "";
}

/** The absolute numbers of the reading that starts with a title of the series; empty without one. */
export function countedNumbers(readings: readonly Reading[], { titles, year }: CountedSeries): readonly number[] {
  const reading = readings.find(({ lead, key }) =>
    titles.some(
      (own) =>
        key.startsWith(own.key) &&
        leadNames(lead, { title: own.title, year }) &&
        ["", lastMarks(own.title)].includes(lastMarks(lead)),
    ),
  );
  return reading?.numbers ?? [];
}

/** The season and episodes a name gives, or the absolute numbers of a series that has them. */
export function numberedEpisodes(name: string, counted: CountedSeries | null): NumberedEpisodes | null {
  const named = namedEpisodes(name);
  if (named !== null || counted === null) {
    return named;
  }
  const episodes = countedNumbers(countedReadings(name), counted);
  return episodes.length === 0 ? null : { season: null, episodes };
}

/** The first and last season a name spans; "S2 - 05" is an episode where those are counted. */
export function seasonsSpanned(name: string, counted: CountedSeries | null): readonly [number, number] | null {
  return counted !== null && /(?<![\p{L}\d])S\d{1,3}[\s_]+-[\s_]+\d/iu.test(name) ? null : seasonSpan(name);
}

export type NumberedEpisode = Pick<
  EpisodeRow,
  "id" | "seasonId" | "episodeNumber" | "absoluteNumber" | "tvdbSeasonNumber" | "tvdbEpisodeNumber"
>;

export interface NumberedSeries<Episode extends NumberedEpisode = NumberedEpisode> {
  readonly episodes: readonly Episode[];
  /** Season row id to season number. */
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly counted: CountedSeries | null;
}

/** The episode of the series that a number in a release name stands for. */
export function findNumbered<Episode extends NumberedEpisode>(
  { episodes, seasonNumbers }: NumberedSeries<Episode>,
  season: number | null,
  number: number,
): Episode | null {
  return season === null
    ? (episodes.find((episode) => episode.absoluteNumber === number) ?? null)
    : translateEpisode({ episodes, seasonNumbers, releaseSeason: season, releaseEpisode: number });
}

/** The one episode a release is for; null when its name tells none, or more by absolute number. */
export function episodeIdFor(series: NumberedSeries, title: string): number | null {
  const { season, episode } = parseRelease(title);
  if (season !== null && episode !== null) {
    return findNumbered(series, season, episode)?.id ?? null;
  }
  const numbered = numberedEpisodes(title, series.counted);
  const [only, ...more] = numbered?.season === null ? numbered.episodes : [];
  return only === undefined || more.length > 0 ? null : (findNumbered(series, null, only)?.id ?? null);
}
