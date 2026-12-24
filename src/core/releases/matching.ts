import type { Release } from "../indexers/types";
import { isLibraryModule, libraryFor, type LibraryModule } from "../libraries";
import type { ItemRow, LibraryRepository } from "../library/repository";
import type { MusicRepository } from "../music/repository";
import { matchRelease, matchReplacement, matchSeasonPack, judgeTitle } from "./matcher";
import { otherTitles } from "./other-titles";
import { parseRelease } from "./parser";
import type { ReleasesRepository } from "./repository";
import { matchMusicRelease, musicSearchQueries, type AlbumFacts, type MusicMatch } from "./music";

export interface Refusal {
  readonly reason: string;
  /** It cannot be told, so a person may grab it all the same. */
  readonly unsure: boolean;
}

/** How the releases of every library are told apart. Album data is read once per matcher. */
export interface ReleaseMatcher {
  readonly find: (
    release: Release,
    candidates: readonly ItemRow[],
    module: LibraryModule,
  ) => ItemRow | null;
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
   * such as "S01E02"; it is the year when absent.
   */
  readonly queries: (item: ItemRow, about?: string) => readonly string[];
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

/** A video search: the title, then the year or what names a part of it. */
export function videoQuery(title: string, suffix: string): string {
  return `${title} ${suffix}`.trimEnd();
}

function withTitle(item: ItemRow, title: string): ItemRow {
  return { ...item, title };
}

export function createReleaseMatcher(sources: {
  readonly music: MusicRepository;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
}): ReleaseMatcher {
  const { music } = sources;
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

  /** The items once more under each of their other titles. */
  function aliasesOf(items: readonly ItemRow[]): readonly ItemRow[] {
    const known = aliases.get(items);
    if (known !== undefined) {
      return known;
    }
    const titles = otherTitles(sources, items);
    const found = items.flatMap((item) =>
      (titles.get(item.id) ?? []).map((title) => withTitle(item, title)),
    );
    aliases.set(items, found);
    return found;
  }

  function findVideo(
    release: Release,
    candidates: readonly ItemRow[],
    module: LibraryModule,
  ): ItemRow | null {
    const byOwnTitle = matchRelease(release, candidates, module);
    const { year, season } = parseRelease(release.title);
    // Without a year or an episode the start of the name would be enough, which asks for mistakes.
    if (byOwnTitle !== null || (year === null && season === null)) {
      return byOwnTitle;
    }
    const alias = matchRelease(release, aliasesOf(candidates), module);
    return candidates.find((item) => item.id === alias?.id) ?? null;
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

  function videoRefusal(item: ItemRow, release: Release): Refusal | null {
    if (!isLibraryModule(item.module)) {
      return null;
    }
    const match = judgeTitle(release, item, { titles: titlesOf(item), module: item.module });
    if (match === "named") {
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
      if (libraryFor(module).media === "video") {
        return findVideo(release, candidates, module);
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
    replaces: (item, currentTitle, release): boolean =>
      isAudio(item)
        ? matchAlbum(item, release).matches
        : [item, ...aliasesOf([item])].some((entry) =>
            matchReplacement(entry, currentTitle, release),
          ),
    names: (item, release): boolean =>
      isLibraryModule(item.module) &&
      (findVideo(release, [item], item.module) !== null ||
        (item.module === "tv" && matchSeasonPack(release, [item, ...aliasesOf([item])]) !== null)),
    refusal: (item, release): Refusal | null =>
      isAudio(item) ? albumRefusal(item, release) : videoRefusal(item, release),
    yearFits: (item, release): boolean => !isAudio(item) || matchAlbum(item, release).yearFits,
    queries: (item, about): readonly string[] => {
      const album = isAudio(item) ? factsOf(item) : null;
      if (album !== null) {
        return musicSearchQueries(album);
      }
      const others = otherTitles(sources, [item]).get(item.id) ?? [];
      const suffix = about ?? String(item.year ?? "");
      return [item.title, ...others.slice(0, OTHER_TITLE_LIMIT)].map((title) =>
        videoQuery(title, suffix),
      );
    },
  };
}
