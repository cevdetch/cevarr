import type { Release } from "../indexers/types";
import { isLibraryModule, libraryFor, type LibraryModule } from "../libraries";
import type { ItemRow } from "../library/repository";
import type { MusicRepository } from "../music/repository";
import { matchRelease, matchReplacement } from "./matcher";
import { matchMusicRelease, musicSearchQueries, type AlbumFacts, type MusicMatch } from "./music";

/** How the releases of every library are told apart. Album data is read once per matcher. */
export interface ReleaseMatcher {
  readonly find: (
    release: Release,
    candidates: readonly ItemRow[],
    module: LibraryModule,
  ) => ItemRow | null;
  /** Whether a release can stand in for a failed one. */
  readonly replaces: (item: ItemRow, currentTitle: string, release: Release) => boolean;
  /** Why the release is not the item, or null. Only albums are judged here. */
  readonly refusal: (item: ItemRow, release: Release) => string | null;
  /** False when the title names a year that no edition has. */
  readonly yearFits: (item: ItemRow, release: Release) => boolean;
  /** What to ask indexers for to find an item that is wanted as a whole. */
  readonly queries: (item: ItemRow) => readonly string[];
}

const UNKNOWN_ALBUM: MusicMatch = {
  matches: false,
  reason: "The album is not known.",
  yearFits: false,
};

function isAudio(item: ItemRow): boolean {
  return isLibraryModule(item.module) && libraryFor(item.module).media === "audio";
}

export function createReleaseMatcher(music: MusicRepository): ReleaseMatcher {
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

  return {
    find: (release, candidates, module): ItemRow | null => {
      if (libraryFor(module).media === "video") {
        return matchRelease(release, candidates, module);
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
        : matchReplacement(item, currentTitle, release),
    refusal: (item, release): string | null =>
      isAudio(item) ? matchAlbum(item, release).reason : null,
    yearFits: (item, release): boolean => !isAudio(item) || matchAlbum(item, release).yearFits,
    queries: (item): readonly string[] => {
      const album = isAudio(item) ? factsOf(item) : null;
      if (album !== null) {
        return musicSearchQueries(album);
      }
      return [item.year === null ? item.title : `${item.title} ${String(item.year)}`];
    },
  };
}
