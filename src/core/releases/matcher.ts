import type { EpisodeRow, ItemRow } from "../library/repository";
import type { Release } from "../indexers/types";
import { parseRelease } from "./parser";
import { isLanguageWord, isShortLanguageForm } from "./release-audio";
import { holdsSeries } from "../libraries";
import type { LibraryModule } from "../libraries";

/**
 * Release → item / release → episode matching.
 *
 * Cevarr matches a release (which uses TVDB numbering for TV) against the
 * library (which uses TMDB numbering). This module owns every release-matching
 * rule in one place: title normalization, season/episode parsing, movie
 * title+year matching, TV title matching, and TVDB-coordinate translation.
 * Callers pass in data they already hold — no repository or database access —
 * so the matcher is pure and unit-testable without a DB.
 */

/** Letters that Unicode does not take apart, as release names spell them. */
const PLAIN_LETTERS: Readonly<Record<string, string>> = {
  ı: "i",
  æ: "ae",
  œ: "oe",
  ø: "o",
  ß: "ss",
};

/** Fold case, accents and "&", then drop everything but letters and digits, so
 *  dot/underscore-separated release titles compare equal to library titles. */
export function normalizeTitle(value: string): string {
  return value
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .toLowerCase()
    .replaceAll(/[ıæœøß]/gu, (letter) => PLAIN_LETTERS[letter] ?? letter)
    .replaceAll("&", " and ")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "");
}

/** Leading "[group]" tags are not part of the title. */
export function withoutLeadingTags(title: string): string {
  return title.replace(/^\s*(?:\[[^\]]*\]\s*)+/u, "");
}

/** Is `text`, the part of a release name in front of its year or episode
 *  number, this title? Allows a country suffix and an "AKA" second title. */
function namesTitle(text: string, title: string): boolean {
  const name = normalizeTitle(text);
  const wanted = normalizeTitle(title);
  if (wanted === "" || !name.startsWith(wanted)) {
    return false;
  }
  return /^(?:|us|uk|au|ca|nz|aka.+)$/u.test(name.slice(wanted.length));
}

const YEAR_TOKEN = /(?<!\d)(?<year>(?:19|20)\d{2})(?!\d)/gu;

/** Does this release target this movie? The text before the movie's year must
 *  be its title. Without any year in the release, the title must lead it. */
export function matchMovie(item: ItemRow, release: Release): boolean {
  const name = withoutLeadingTags(release.title);
  const years = [...name.matchAll(YEAR_TOKEN)];
  if (years.length === 0) {
    const title = normalizeTitle(item.title);
    return title !== "" && normalizeTitle(name).startsWith(title);
  }
  return years.some(
    (match) =>
      (item.year === null || Number(match[0]) === item.year) && namesTitle(name.slice(0, match.index), item.title),
  );
}

/** A site named in front of the title, such as "www.example.org - ". */
const SITE_PREFIX = /^\s*www\.[\p{L}\p{N}.-]+\s*-\s*/iu;
const ARTICLE = /^[^\p{L}\p{N}]*(?:the|a|an)[\s._-]+/iu;
/** A country or year some titles carry to tell them from others of the name. */
const TITLE_SUFFIX = /\s*\((?:US|UK|AU|CA|NZ|(?:19|20)\d{2})\)\s*$/iu;
const OTHER_NAMES = /\s\/\s|\||(?<![\p{L}\p{N}])AKA(?![\p{L}\p{N}])/u;
const SEASON_OR_EPISODE =
  /(?<![\p{L}\p{N}])(?:S\d{1,3}(?=E\d|(?![\p{L}\p{N}]))|\d{1,2}x\d{2,3}(?!\d)|Seasons?[ ._-]*\d{1,3}|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)[ ._-]+season)/giu;
/** What can stand between a series title and its season. */
const BEFORE_SEASON =
  /[^\p{L}\p{N}]*(?:(?:19|20)\d{2}|(?:the[ ._]+)?complete(?:[ ._]+series)?|collection|series|seasons?)[^\p{L}\p{N}]*$/iu;
/** An edition, repack or format word at the end of the part before a year. */
const EDITION_TAIL =
  /[^\p{L}\p{N}]+(?:director['’]?s[ ._]+cut|(?:the[ ._]+)?(?:final|ultimate)[ ._]+(?:cut|edition)|(?:extended|theatrical)(?:[ ._]+(?:cut|edition))?|(?:\d+(?:st|[n]d|rd|th)[ ._]+)?anniversary(?:[ ._]+edition)?|(?:special|collector['’]?s)[ ._]+edition|criterion(?:[ ._]+collection)?|open[ ._]+matte|remastered|restored|redux|unrated|uncut|imax|proper|repack|rerip|internal|limited|hybrid|dc|3d|uhd|4k)[^\p{L}\p{N}]*$/iu;
/** Edition words that are also the sign of a sequel or part of a title. */
const DOUBTFUL_TAIL = /[^\p{L}\p{N}]+(?:dc|3d|(?<!\d(?:st|[n]d|rd|th)[ ._]+)anniversary)[^\p{L}\p{N}]*$/iu;
/** After one of these, a release name holds technical details only. */
const SOURCE_OR_RESOLUTION =
  /^(?:2160p|(?:3840|1920|1280)x\d{3,4}|1080[pi]|720p|576p|480p|4k|uhd|blu|bluray|bdrip|bd|brrip|bdremux|remux|web|webdl|webrip|hdtv|pdtv|sdtv|tvrip|dvdrip|dvd|dvdr|dvd[59]|hddvd|hdrip|hdcam|camrip|cam|hdts|telesync|hdtc|telecine|screener|dvdscr|workprint|rawhd|brdisk|bd(?:25|50|66|100)) /u;
/** What else may follow a title that no year or season marks off. */
const AFTER_TITLE =
  /^(?:directors cut|(?:the )?(?:final|ultimate) (?:cut|edition)|(?:extended|theatrical)(?: cut| edition)?|(?:special|collectors|anniversary) edition|open matte|remastered|restored|redux|unrated|uncut|imax|proper|repack|rerip|internal|limited|hybrid|criterion|dc|3d|english|french|german|spanish|italian|turkish|japanese|korean|hindi|russian|multi|dual|dubbed|dub|subbed|subs|sub|vostfr|truefrench|eng|ger|fr[e]|spa|ita|tur|dl|[xh]26[45]|h 26[45]|hevc|avc|av1|xvid|divx|10bit|8bit|hdr10(?:p|plus)?|hdr|dv|dovi|sdr|(?:aac|ac3|eac3|dts|truehd|ddp|dd)\d?(?: \d)?|atmos|flac|mp3|amzn|nf|dsnp|hmax|atvp|mkv|mp4|avi|(?:the )?complete(?: series)?|collection|series|seasons|specials?|(?:19|20)\d\d(?: \d\d \d\d)?|episode \d{1,4}|(?:e|ep)\d{1,4}|audio|nordic|norsk|svensk|dansk|suomi|swesub|swedub|dksub|dkdub|nosub|norsub|nordub|finsub|trsub) /u;
/** A series may number an episode, or a range of them, with nothing in front. */
const EPISODE_NUMBER = /^\d{2,4}(?:v\d)? /u;
/** The day an episode aired, after which its subject or guest may be named. */
const AIR_DATE = /^(?:19|20)\d\d (?:0[1-9]|1[0-2]) (?:0[1-9]|[12]\d|3[01]) /u;

const NUMBERS: Readonly<Record<string, string>> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  ii: "2",
  iii: "3",
  iv: "4",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
};

/** The words of a name, with a numeral after the first word written in digits. */
function words(value: string): readonly string[] {
  const found = value
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll(/['’]/gu, "")
    .split(/[^\p{L}\p{N}&]+/u)
    .filter((word) => word !== "");
  return found.map((word, index) => {
    // Kept in capitals, as "IT" is a language where "It" is a word.
    if (index > 0 && isShortLanguageForm(word)) {
      return word;
    }
    const lower = word.toLowerCase();
    const before = found[index - 1];
    if (before === undefined) {
      return lower;
    }
    const part = /^(?:part|chapter|volume|vol)$/iu.test(before);
    // A single letter is a numeral only where it cannot be part of an initialism.
    if (lower === "i") {
      return part ? "1" : lower;
    }
    if (lower === "v" || lower === "x") {
      const digits = lower === "v" ? "5" : "10";
      return part || before.length > 1 ? digits : lower;
    }
    return NUMBERS[lower] ?? lower;
  });
}

function spelled(value: string): string {
  return words(value).join(" ");
}

function withoutArticle(value: string): string {
  return value.trim().replace(ARTICLE, "");
}

interface TitlePart {
  readonly text: string;
  /** A word was taken off that only an edition of the same year can explain. */
  readonly doubtful: boolean;
}

/** The part as it is, then with each edition word at its end taken off. */
function withoutEditions(part: string): readonly TitlePart[] {
  const parts = [{ text: part, doubtful: false }];
  let doubtful = false;
  for (let rest = part; EDITION_TAIL.test(rest);) {
    doubtful ||= DOUBTFUL_TAIL.test(rest);
    rest = rest.replace(EDITION_TAIL, "");
    parts.push({ text: rest, doubtful });
  }
  return parts;
}

/** The parts of a release name that may be its title. */
function titleParts(name: string, module: LibraryModule): readonly string[] {
  if (holdsSeries(module)) {
    const leads = [...name.matchAll(SEASON_OR_EPISODE)].map((found) => name.slice(0, found.index));
    return leads.flatMap((lead) => {
      const parts = [lead];
      for (let part = lead; BEFORE_SEASON.test(part);) {
        part = part.replace(BEFORE_SEASON, "");
        parts.push(part);
      }
      return parts;
    });
  }
  // The last year past the start dates the release; an earlier one belongs to the title.
  const year = [...name.matchAll(YEAR_TOKEN)].findLast((found) => found.index > 0);
  return year === undefined ? [] : [name.slice(0, year.index)];
}

/** The length of the detail of a release at the start of these words, or 0. */
function detailLength(text: string, module: LibraryModule): number {
  const detail = AFTER_TITLE.exec(text) ?? (holdsSeries(module) ? EPISODE_NUMBER.exec(text) : null);
  if (detail !== null) {
    return detail[0].length;
  }
  const word = text.slice(0, text.indexOf(" "));
  return isLanguageWord(word) ? word.length + 1 : 0;
}

/** Whether only technical details follow, up to a release group at the very end. */
function onlyDetails(
  rest: readonly string[],
  { grouped, module }: { readonly grouped: boolean; readonly module: LibraryModule },
): boolean {
  let text = rest.map((word) => `${word} `).join("");
  let seen = 0;
  while (text !== "") {
    if (SOURCE_OR_RESOLUTION.test(text) || (holdsSeries(module) && AIR_DATE.test(text))) {
      return true;
    }
    const length = detailLength(text, module);
    if (length === 0) {
      return grouped && seen > 0 && text.indexOf(" ") === text.length - 1;
    }
    text = text.slice(length);
    seen += 1;
  }
  return true;
}

/** Whether a release name is this title, may be it, or is another. */
export type TitleMatch = "named" | "maybe" | "other";

/** Judges a name that no year or season divides: the title, then details of the release. */
function startsAsTitle(text: string, title: string, module: LibraryModule): TitleMatch {
  const wanted = normalizeTitle(spelled(title));
  // Anime numbers its episodes after a dash.
  const marked = holdsSeries(module) ? text.replace(/\s-\s(?<episode>\d{1,4})(?:v\d)?(?!\d)/u, " E$<episode> ") : text;
  const found = words(marked);
  const grouped = /-[\p{L}\p{N}]+\s*$/u.test(text);
  let match: TitleMatch = "other";
  for (const index of found.keys()) {
    if (wanted === "" || normalizeTitle(found.slice(0, index + 1).join(" ")) !== wanted) {
      continue;
    }
    const rest = found.slice(index + 1);
    if (onlyDetails(rest, { grouped, module })) {
      return "named";
    }
    // With a year it is marked off from the title, which makes it another one.
    if (!rest.some((word) => /^(?:19|20)\d\d$/u.test(word))) {
      match = "maybe";
    }
  }
  return match;
}

/** The surest of these. */
function surest(matches: readonly TitleMatch[]): TitleMatch {
  if (matches.includes("named")) {
    return "named";
  }
  return matches.includes("maybe") ? "maybe" : "other";
}

function namesSpelled(part: string, title: string): boolean {
  return namesTitle(spelled(part), spelled(title));
}

/**
 * Whether a video release is, or may be, this film or series by any of its titles.
 * Looser than the automatic match, as a person reads the results: the year is
 * not compared unless a leading article has to be dropped, edition words before
 * the year are passed over, and numerals may be spelled either way.
 */
export function judgeTitle(
  release: Release,
  item: ItemRow,
  { titles, module }: { readonly titles: readonly string[]; readonly module: LibraryModule },
): TitleMatch {
  const name = withoutLeadingTags(release.title.replaceAll("_", " ").replace(SITE_PREFIX, ""));
  const wanted = titles.flatMap((title) => [title, title.replace(TITLE_SUFFIX, "")]);
  // The title and the item's year, however many years follow.
  const hasYear = [...name.matchAll(YEAR_TOKEN)].length > 0;
  if (
    module === "movies" &&
    hasYear &&
    wanted.some((title) => matchMovie({ ...item, title }, { ...release, title: name }))
  ) {
    return "named";
  }
  // A film such as "Blade Runner 2049" posted without its release year.
  if (
    module === "movies" &&
    wanted.some((title) => /(?:19|20)\d{2}/u.test(title) && startsAsTitle(name, title, module) === "named")
  ) {
    return "named";
  }
  const marked = titleParts(name, module);
  if (marked.length === 0) {
    return surest(
      name
        .split(OTHER_NAMES)
        .flatMap((part) =>
          wanted.flatMap((title) => [
            startsAsTitle(part, title, module),
            startsAsTitle(withoutArticle(part), withoutArticle(title), module),
          ]),
        ),
    );
  }
  const parts = marked.flatMap((part) => part.split(OTHER_NAMES)).flatMap((part) => withoutEditions(part));
  const dated =
    module === "movies"
      ? [...name.matchAll(YEAR_TOKEN)].findLast((found) => found.index > 0)
      : [...(marked[0] ?? "").matchAll(YEAR_TOKEN)].at(-1);
  const near = dated === undefined || item.year === null || Math.abs(Number(dated[0]) - item.year) <= 1;
  const named = parts.some(
    ({ text, doubtful }) =>
      (near || !doubtful) &&
      wanted.some(
        (title) => namesSpelled(text, title) || (near && namesSpelled(withoutArticle(text), withoutArticle(title))),
      ),
  );
  return named ? "named" : "other";
}

const EPISODE_COORDINATES = /(?:^|[^\d])S\d{1,3}E\d{1,4}(?:[^\d]|$)/iu;
const SEASON_COORDINATES = /(?:^|[^\p{L}\p{N}])(?:S|Season[ ._-]*)\d{1,3}(?![\p{L}\p{N}])/iu;

/** Whether the text in front of an episode number is this title, optionally with its year. */
export function leadNames(lead: string, { title, year }: Pick<ItemRow, "title" | "year">): boolean {
  if (namesTitle(lead, title)) {
    return true;
  }
  const trailingYear = /[^\p{L}\p{N}](?<year>(?:19|20)\d{2})[^\p{L}\p{N}]*$/u.exec(lead);
  return (
    trailingYear !== null &&
    (year === null || Number(trailingYear.groups?.year) === year) &&
    namesTitle(lead.slice(0, trailingYear.index), title)
  );
}

/** The series named by the text before the coordinates, optionally with its year. */
function seriesBefore(release: Release, items: readonly ItemRow[], pattern: RegExp): ItemRow | null {
  const name = withoutLeadingTags(release.title);
  const coordinates = pattern.exec(name);
  if (coordinates === null) {
    return null;
  }
  const lead = name.slice(0, coordinates.index);
  return items.find((item) => leadNames(lead, item)) ?? null;
}

/** Does this release target any of these TV items? Requires SxE coordinates;
 *  the text before them must be the series title, optionally with its year. */
export function matchTvRelease(release: Release, items: readonly ItemRow[]): ItemRow | null {
  return seriesBefore(release, items, EPISODE_COORDINATES);
}

/** The same for a release named for a whole season. */
export function matchSeasonPack(release: Release, items: readonly ItemRow[]): ItemRow | null {
  return seriesBefore(release, items, SEASON_COORDINATES);
}

/** Match a release against candidate items for a module. Dispatches to movie
 *  or TV matching based on module. */
export function matchRelease(release: Release, candidates: readonly ItemRow[], module: LibraryModule): ItemRow | null {
  if (holdsSeries(module)) {
    return matchTvRelease(release, candidates);
  }
  return candidates.find((item) => matchMovie(item, release)) ?? null;
}

/** Are these two releases the same episode? Used to avoid re-grabbing a
 *  release the user already has in flight. Returns true when either title has
 *  no SxE coordinates (can't compare → treat as same). */
export function sameEpisode(currentTitle: string, release: Release): boolean {
  const current = parseRelease(currentTitle);
  if (current.season === null || current.episode === null) {
    return true;
  }
  const parsed = parseRelease(release.title);
  return parsed.season === current.season && parsed.episode === current.episode;
}

/** Can this release stand in for a failed one: same movie, same episode, or
 *  a pack of the same season? */
export function matchReplacement(item: ItemRow, currentTitle: string, release: Release): boolean {
  if (item.module === "movies") {
    return matchMovie(item, release);
  }
  const current = parseRelease(currentTitle);
  if (current.season !== null && current.episode !== null) {
    return matchTvRelease(release, [item]) !== null && sameEpisode(currentTitle, release);
  }
  const parsed = parseRelease(release.title);
  const title = normalizeTitle(item.title);
  return (
    title !== "" &&
    normalizeTitle(withoutLeadingTags(release.title)).startsWith(title) &&
    parsed.season === current.season &&
    parsed.episode === null
  );
}

/**
 * Resolve release coordinates (TVDB numbering) to a stored library episode.
 * Exact TVDB match first; identity (TMDB numbers) as fallback so unmapped
 * series behave exactly as before. Season 0 (specials) returns null because
 * TMDB and TheTVDB number specials differently. `seasonNumbers` maps season
 * row id → season number (the library repository's `findSeasonsBySeries` shape).
 */
export function translateEpisode<
  Episode extends Pick<EpisodeRow, "seasonId" | "episodeNumber" | "tvdbSeasonNumber" | "tvdbEpisodeNumber">,
>(options: {
  readonly episodes: readonly Episode[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly releaseSeason: number;
  readonly releaseEpisode: number;
}): Episode | null {
  const { episodes, seasonNumbers, releaseSeason, releaseEpisode } = options;
  if (releaseSeason <= 0) {
    return null;
  }
  const byTvdb = episodes.find(
    (episode) => episode.tvdbSeasonNumber === releaseSeason && episode.tvdbEpisodeNumber === releaseEpisode,
  );
  if (byTvdb !== undefined) {
    return byTvdb;
  }
  return (
    episodes.find(
      (episode) => seasonNumbers.get(episode.seasonId) === releaseSeason && episode.episodeNumber === releaseEpisode,
    ) ?? null
  );
}
