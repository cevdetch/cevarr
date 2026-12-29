/* eslint-disable import/max-dependencies -- every library's matching meets here */
import type { BooksRepository, StoredBookFacts } from "../books/repository";
import type { Release } from "../indexers/types";
import { holdsSeries, isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { ItemRow, LibraryRepository } from "../library/repository";
import type { MusicRepository } from "../music/repository";
import { bookSearchQueries, matchBookRelease } from "./books";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFacts } from "./books";
import { judgeTitle, matchRelease, matchReplacement, matchSeasonPack } from "./matcher";
import { otherTitles } from "./other-titles";
import { countedNumbers, countedReadings, countedSeries } from "./numbered-episodes";
import type { CountedSeries } from "./numbered-episodes";
import { namedEpisodes, parseRelease } from "./parser";
import type { ReleasesRepository } from "./repository";
import { matchMusicRelease, musicSearchQueries } from "./music";
import type { AlbumFacts, MusicMatch } from "./music";

export interface Refusal {
  readonly reason: string;
  /** It cannot be told, so a person may grab it all the same. */
  readonly unsure: boolean;
}

/** How the releases of every library are told apart. Album and book data is read once per matcher. */
export interface ReleaseMatcher {
  readonly find: (release: Release, candidates: readonly ItemRow[], module: LibraryModule) => ItemRow | null;
  /** Whether a release can stand in for a failed one. */
  readonly replaces: (item: ItemRow, currentTitle: string, release: Release) => boolean;
  /** Whether a video release is named for the item: the film, or an episode or season of it. */
  readonly names: (item: ItemRow, release: Release) => boolean;
  /** Why the release is not, or may not be, the item; null when it is. */
  readonly refusal: (item: ItemRow, release: Release) => Refusal | null;
  /** False when the title names a year that no edition has. */
  readonly yearFits: (item: ItemRow, release: Release) => boolean;
  /**
   * What to ask indexers for to find an item. `about` follows each title of a video,
   * such as "S01E02", or each of several in turn; it is the year when absent.
   */
  readonly queries: (item: ItemRow, about?: string | readonly string[]) => readonly string[];
}

/** Titles searched for besides the item's own. */
const OTHER_TITLE_LIMIT = 2;

const UNKNOWN_ALBUM: MusicMatch = {
  matches: false,
  reason: "The album is not known.",
  yearFits: false,
};

function isAudio(item: ItemRow): boolean {
  return isLibraryModule(item.module) && libraryFor(item.module).media === "audio";
}

/** An ebook or an audiobook. */
function isBook(item: ItemRow): boolean {
  if (!isLibraryModule(item.module)) {
    return false;
  }
  const { media } = libraryFor(item.module);
  return media === "text" || media === "speech";
}

/** A video search: the title, then the year or what names a part of it. */
export function videoQuery(title: string, suffix: string): string {
  return `${title} ${suffix}`.trimEnd();
}

export function toBookFacts(stored: StoredBookFacts): BookFacts {
  const { otherTitles: translations, otherWorks, series, ...rest } = stored;
  const position = Number(series?.position ?? Number.NaN);
  return {
    ...rest,
    otherLanguageTitles: translations,
    otherTitles: otherWorks,
    series: series === null ? null : { name: series.name, position: Number.isFinite(position) ? position : null },
  };
}

function withTitle(item: ItemRow, title: string): ItemRow {
  return { ...item, title };
}

export function createReleaseMatcher(sources: {
  readonly music: MusicRepository;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly books: Pick<BooksRepository, "bookFacts">;
}): ReleaseMatcher {
  const { music } = sources;
  const bookFacts = new Map<number, BookFacts | null>();
  const aliases = new WeakMap<readonly ItemRow[], readonly ItemRow[]>();
  const facts = new Map<number, AlbumFacts | null>();

  function factsOf(item: ItemRow): AlbumFacts | null {
    const known = facts.get(item.id);
    if (known !== undefined) {
      return known;
    }
    const read = music.albumFacts(item.id);
    facts.set(item.id, read);
    return read;
  }

  function matchAlbum(item: ItemRow, release: Release): MusicMatch {
    const album = factsOf(item);
    return album === null ? UNKNOWN_ALBUM : matchMusicRelease(release.title, album);
  }

  function factsOfBook(item: ItemRow): BookFacts | null {
    const known = bookFacts.get(item.id);
    if (known !== undefined) {
      return known;
    }
    const stored = sources.books.bookFacts(item.id);
    const read = stored === null ? null : toBookFacts(stored);
    bookFacts.set(item.id, read);
    return read;
  }

  function bookRefusal(item: ItemRow, release: Release): Refusal | null {
    const book = factsOfBook(item);
    if (book === null) {
      return { reason: "The book is not known.", unsure: false };
    }
    const { title, size, categories = [] } = release;
    const { verdict, reason } = matchBookRelease({ title, size, categories }, book);
    return verdict === "match" ? null : { reason: reason ?? "", unsure: verdict === "unsure" };
  }

  /** Only a sure match is taken without a person. */
  function isSureBook(item: ItemRow, release: Release): boolean {
    return bookRefusal(item, release) === null;
  }

  /** The items once more under each of their other titles. */
  function aliasesOf(items: readonly ItemRow[]): readonly ItemRow[] {
    const known = aliases.get(items);
    if (known !== undefined) {
      return known;
    }
    const titles = otherTitles(sources, items);
    const found = items.flatMap((item) => (titles.get(item.id) ?? []).map((title) => withTitle(item, title)));
    aliases.set(items, found);
    return found;
  }

  const allTitles = new Map<number, readonly string[]>();

  /** Every title the item is known by, whatever its profile asks for. */
  function titlesOf(item: ItemRow): readonly string[] {
    const known = allTitles.get(item.id) ?? [
      item.title,
      ...(sources.library.findTitles([item.id]).get(item.id) ?? []).map((row) => row.title),
    ];
    allTitles.set(item.id, known);
    return known;
  }

  const counted = new Map<number, CountedSeries | null>();

  function countedOf(item: ItemRow): CountedSeries | null {
    const known = counted.get(item.id);
    if (known !== undefined) {
      return known;
    }
    const read = countedSeries(item, titlesOf(item).slice(1));
    counted.set(item.id, read);
    return read;
  }

  /** The series whose title stands in front of an absolute number; null when two answer to it. */
  function findCounted(release: Release, candidates: readonly ItemRow[]): ItemRow | null {
    const readings = countedReadings(release.title);
    if (readings.length === 0) {
      return null;
    }
    const named = (series: CountedSeries | null): boolean =>
      series !== null && countedNumbers(readings, series).length > 0;
    const own = candidates.filter((item) => named(countedSeries(item, [])));
    const found = own.length > 0 ? own : candidates.filter((item) => named(countedOf(item)));
    return found.length === 1 ? (found[0] ?? null) : null;
  }

  function findVideo(release: Release, candidates: readonly ItemRow[], module: LibraryModule): ItemRow | null {
    const byNumber =
      libraryFor(module).absoluteNumbers && namedEpisodes(release.title) === null
        ? findCounted(release, candidates)
        : null;
    if (byNumber !== null) {
      return byNumber;
    }
    const byOwnTitle = matchRelease(release, candidates, module);
    const { year, season } = parseRelease(release.title);
    // Without a year or an episode the start of the name would be enough, which asks for mistakes.
    if (byOwnTitle !== null || (year === null && season === null)) {
      return byOwnTitle;
    }
    const alias = matchRelease(release, aliasesOf(candidates), module);
    return candidates.find((item) => item.id === alias?.id) ?? null;
  }

  function videoRefusal(item: ItemRow, release: Release): Refusal | null {
    if (!isLibraryModule(item.module)) {
      return null;
    }
    const match = judgeTitle(release, item, { titles: titlesOf(item), module: item.module });
    if (match === "named" || (match === "maybe" && findCounted(release, [item]) !== null)) {
      return null;
    }
    return match === "maybe"
      ? { reason: "May be another title", unsure: true }
      : { reason: "Another title", unsure: false };
  }

  function albumRefusal(item: ItemRow, release: Release): Refusal | null {
    const { reason } = matchAlbum(item, release);
    return reason === null ? null : { reason, unsure: false };
  }

  return {
    find: (release, candidates, module): ItemRow | null => {
      const { media } = libraryFor(module);
      if (media === "video") {
        return findVideo(release, candidates, module);
      }
      if (media !== "audio") {
        return candidates.find((item) => isSureBook(item, release)) ?? null;
      }
      let found: ItemRow | null = null;
      for (const item of candidates) {
        const { matches, yearFits } = matchAlbum(item, release);
        // Two albums of one name are told apart by the year.
        if (matches && yearFits) {
          return item;
        }
        found ??= matches ? item : null;
      }
      return found;
    },
    replaces: (item, currentTitle, release): boolean => {
      if (isBook(item)) {
        return isSureBook(item, release);
      }
      return isAudio(item)
        ? matchAlbum(item, release).matches
        : [item, ...aliasesOf([item])].some((entry) => matchReplacement(entry, currentTitle, release));
    },
    names: (item, release): boolean => {
      if (isBook(item)) {
        return isSureBook(item, release);
      }
      return (
        isLibraryModule(item.module) &&
        (findVideo(release, [item], item.module) !== null ||
          (holdsSeries(item.module) && matchSeasonPack(release, [item, ...aliasesOf([item])]) !== null))
      );
    },
    refusal: (item, release): Refusal | null => {
      if (isBook(item)) {
        return bookRefusal(item, release);
      }
      return isAudio(item) ? albumRefusal(item, release) : videoRefusal(item, release);
    },
    yearFits: (item, release): boolean => !isAudio(item) || matchAlbum(item, release).yearFits,
    queries: (item, about): readonly string[] => {
      const book = isBook(item) ? factsOfBook(item) : null;
      if (book !== null) {
        return bookSearchQueries(book);
      }
      const album = isAudio(item) ? factsOf(item) : null;
      if (album !== null) {
        return musicSearchQueries(album);
      }
      const others = otherTitles(sources, [item]).get(item.id) ?? [];
      const suffixes = typeof about === "object" ? about : [about ?? String(item.year ?? "")];
      return [item.title, ...others.slice(0, OTHER_TITLE_LIMIT)].flatMap((title) =>
        suffixes.map((suffix) => videoQuery(title, suffix)),
      );
    },
  };
}
