/* eslint-disable import/max-dependencies -- the service joins the catalogue, the library and grabs */
import { readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { grabIfStillWanted } from "../../core/downloads/automatic-grab";
import { createMediaFilesRepository } from "../../core/import/repository";
import type { Release } from "../../core/indexers/types";
import { libraryFor } from "../../core/libraries";
import type { ArtistHit, Edition, MusicBrainzClient } from "../../core/metadata/musicbrainz";
import type { MusicDeps } from "../../core/modules";
import { loadAlbum, pinEdition, type EditionDeps } from "../../core/music/editions";
import {
  createMusicRepository,
  MUSIC_PROVIDER,
  type ArtistRow,
  type CatalogueRow,
  type Follow,
  type MusicRepository,
} from "../../core/music/repository";
import { releaseGuid } from "../../core/releases/grab-decision";

/** Which albums a new artist starts with. */
export type FirstAlbums = "none" | "albums" | "latest";

export interface SearchOutcome {
  /** Title of the release that was grabbed, or null with the reason. */
  readonly grabbed: string | null;
  readonly reason: string;
}

export interface MusicService {
  readonly music: MusicRepository;
  readonly searchArtists: (query: string) => Promise<readonly ArtistHit[]>;
  readonly lookUpArtist: (providerId: string) => Promise<{ name: string; about: string }>;
  readonly addArtist: (input: {
    readonly providerId: string;
    readonly qualityProfileId: number | null;
    readonly rootFolderId: number | null;
    readonly follow: Follow;
    readonly albums: FirstAlbums;
  }) => Promise<{ readonly artist: ArtistRow; readonly wanted: number }>;
  /** Reads the artist again and, when it is followed, wants its new albums. */
  readonly refreshArtist: (artistId: number, urgent: boolean) => Promise<void>;
  /** Makes catalogue entries wanted. Their tracks and a first search follow in the background. */
  readonly wantAlbums: (artistId: number, providerIds: readonly string[]) => readonly number[];
  readonly refreshAlbum: (itemId: number) => Promise<void>;
  readonly listEditions: (itemId: number) => Promise<readonly Edition[]>;
  readonly pinEdition: (itemId: number, editionId: string) => Promise<boolean>;
  /** Back to the edition Cevarr picks itself. */
  readonly unpinEdition: (itemId: number) => Promise<void>;
  readonly searchAlbum: (itemId: number) => Promise<SearchOutcome>;
  readonly deleteAlbum: (itemId: number, deleteFiles: boolean) => Promise<boolean>;
  /** Albums that were added but whose tracks were never read. */
  readonly loadMissing: (limit: number) => Promise<number>;
  /** Resolves when nothing is being read in the background. */
  readonly settled: () => Promise<void>;
}

/** Albums that count as an artist's own: no live records, compilations or soundtracks. */
export function isStudioAlbum(entry: CatalogueRow): boolean {
  return entry.primaryType === "Album" && entry.secondaryTypes.length === 0;
}

function isOut(entry: CatalogueRow, today: string): boolean {
  const date = entry.releaseDate ?? "";
  return date !== "" && date <= today.slice(0, date.length);
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A catalogue entry counts as new when it came out this shortly before the last look. */
const RECENT_DAYS = 90;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Removes a folder with nothing but the cover left, and the artist folder once it is empty. */
function removeAlbumFolder(folder: string): void {
  try {
    const names = readdirSync(folder);
    if (names.every((name) => /^cover\.\w+$/u.test(name))) {
      for (const name of names) {
        unlinkSync(path.join(folder, name));
      }
      rmdirSync(folder);
      rmdirSync(path.dirname(folder));
    }
  } catch {
    // The folder is gone or still in use.
  }
}

export function createMusicService(context: MusicDeps): MusicService {
  const { db, library, logger, releases, grabDecision } = context;
  const music = createMusicRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  let background: Promise<void> = Promise.resolve();

  function musicbrainz(): MusicBrainzClient {
    if (context.musicbrainz === undefined) {
      throw new Error("MusicBrainz is not available");
    }
    return context.musicbrainz;
  }

  function editionDeps(): EditionDeps {
    return { library, music, musicbrainz: musicbrainz() };
  }

  function markSeen(found: readonly Release[]): void {
    const rows = context.indexers.enabled();
    for (const release of found) {
      const indexerId = rows.find((row) => row.name === release.indexer)?.id;
      if (indexerId !== undefined) {
        context.seenReleases.mark(indexerId, releaseGuid(release));
      }
    }
  }

  async function searchAlbum(itemId: number): Promise<SearchOutcome> {
    const item = library.findItemById(itemId);
    if (item === null || grabDecision.wantedTargets(itemId).length === 0) {
      return { grabbed: null, reason: "Nothing is wanted for this album right now." };
    }
    try {
      const results = await Promise.all(
        grabDecision.queries(item).map(async (query) => {
          const page = await context.indexers.search({ query, mediaType: "music" });
          return page;
        }),
      );
      const found = results.flat();
      markSeen(found);
      const { grabs, held } = grabDecision.plan("music", found, { itemId });
      const [planned] = grabs;
      if (planned !== undefined) {
        const grabbed = await grabIfStillWanted(context, planned);
        return grabbed === null
          ? { grabbed: null, reason: "Another download for this album is under way." }
          : { grabbed: grabbed.title, reason: "" };
      }
      const [waiting] = held;
      if (waiting !== undefined) {
        const hours = Math.ceil(waiting.delayMinutes / 60);
        return {
          grabbed: null,
          reason: `Only a lower quality was found. It is taken after ${String(hours)} h without a better one.`,
        };
      }
      return { grabbed: null, reason: `None of ${String(found.length)} releases fits this album.` };
    } catch (error) {
      logger.error("album search failed", { itemId, error: messageOf(error) });
      return { grabbed: null, reason: "The search or the grab failed. The log says why." };
    }
  }

  async function loadAndSearch(itemIds: readonly number[]): Promise<void> {
    for (const itemId of itemIds) {
      try {
        // eslint-disable-next-line no-await-in-loop -- MusicBrainz takes one request at a time
        await loadAlbum(editionDeps(), itemId);
      } catch (error) {
        logger.error("album details not read", { itemId, error: messageOf(error) });
      }
      // eslint-disable-next-line no-await-in-loop -- indexers are asked for one album at a time
      await searchAlbum(itemId);
    }
  }

  function wantAlbums(artistId: number, providerIds: readonly string[]): readonly number[] {
    const artist = music.findArtist(artistId);
    if (artist === null) {
      return [];
    }
    const wanted = new Set(providerIds);
    const added: number[] = [];
    for (const entry of music.listCatalogue(artistId)) {
      if (!wanted.has(entry.providerId) || entry.itemId !== null) {
        continue;
      }
      const year = Number(entry.releaseDate?.slice(0, 4) ?? "");
      db.transaction((): void => {
        const { id } = library.upsertItem({
          module: "music",
          type: libraryFor("music").itemType,
          title: entry.title,
          sortTitle: entry.title,
          year: year > 0 ? year : null,
          overview: "",
          posterPath: "",
          provider: MUSIC_PROVIDER,
          providerId: entry.providerId,
          monitor: true,
          rootFolderId: artist.rootFolderId,
          folderPath: "",
          status: "wanted",
        });
        music.saveAlbum(id, {
          artistId,
          artistCredit: artist.name,
          artistIds: [artist.providerId],
          primaryType: entry.primaryType,
          secondaryTypes: entry.secondaryTypes,
          releaseDate: entry.releaseDate,
        });
        releases.setItemQualityProfile(id, artist.qualityProfileId);
        added.push(id);
      })();
    }
    if (added.length > 0) {
      const before = background;
      background = (async (): Promise<void> => {
        await before;
        await loadAndSearch(added);
      })();
    }
    return added;
  }

  async function addArtist(
    input: Parameters<MusicService["addArtist"]>[0],
  ): ReturnType<MusicService["addArtist"]> {
    const urgent = { urgent: true };
    const details = await musicbrainz().getArtist(input.providerId, urgent);
    const groups = await musicbrainz().listReleaseGroups(details.id, urgent);
    const artist =
      music.findArtistByProvider(details.id) ??
      music.addArtist({
        providerId: details.id,
        name: details.name,
        sortName: details.sortName,
        disambiguation: details.disambiguation,
        aliases: details.aliases,
        follow: input.follow,
        qualityProfileId: input.qualityProfileId,
        rootFolderId: input.rootFolderId,
      });
    music.saveCatalogue(artist.id, groups);
    const today = new Date().toISOString();
    // The catalogue lists the newest first.
    const albums = music
      .listCatalogue(artist.id)
      .filter((entry) => isStudioAlbum(entry) && isOut(entry, today));
    const count = { none: 0, latest: 1, albums: albums.length }[input.albums];
    const wanted = wantAlbums(
      artist.id,
      albums.slice(0, count).map((entry) => entry.providerId),
    );
    return { artist, wanted: wanted.length };
  }

  async function refreshArtist(artistId: number, urgent: boolean): Promise<void> {
    const before = music.findArtist(artistId);
    if (before === null) {
      return;
    }
    const details = await musicbrainz().getArtist(before.providerId, { urgent });
    const groups = await musicbrainz().listReleaseGroups(before.providerId, { urgent });
    // The settings may have changed, or the artist gone, while MusicBrainz answered.
    const artist = music.findArtist(artistId);
    if (artist === null) {
      return;
    }
    music.updateArtist(artistId, {
      name: details.name,
      sortName: details.sortName,
      disambiguation: details.disambiguation,
      aliases: details.aliases,
    });
    const unknown = new Set(music.saveCatalogue(artistId, groups));
    for (const entry of music.listCatalogue(artistId)) {
      const album = entry.itemId === null ? null : music.findAlbum(entry.itemId);
      if (album !== null) {
        // The day of an announced album often moves.
        music.saveAlbum(album.itemId, { ...album, releaseDate: entry.releaseDate });
      }
    }
    if (artist.follow === "new" && before.refreshedAt !== null) {
      // MusicBrainz also gains old records; only recent ones are new albums.
      const since = new Date(new Date(before.refreshedAt).getTime() - RECENT_DAYS * DAY_MS)
        .toISOString()
        .slice(0, 10);
      wantAlbums(
        artistId,
        music
          .listCatalogue(artistId)
          .filter((entry) => unknown.has(entry.providerId) && isStudioAlbum(entry))
          .filter((entry) => {
            const date = entry.releaseDate ?? "";
            return date !== "" && date >= since.slice(0, date.length);
          })
          .map((entry) => entry.providerId),
      );
    }
  }

  function isMissing(itemId: number): boolean {
    return music.findAlbum(itemId)?.editionId === null;
  }

  return {
    music,
    searchAlbum,
    wantAlbums,
    addArtist,
    refreshArtist,

    searchArtists: async (query): Promise<readonly ArtistHit[]> => {
      const hits = await musicbrainz().searchArtists(query, { urgent: true });
      return hits;
    },

    lookUpArtist: async (providerId): Promise<{ name: string; about: string }> => {
      const artist = await musicbrainz().getArtist(providerId, { urgent: true });
      const about = [artist.disambiguation, artist.type, artist.country];
      return {
        name: artist.name,
        about: about.filter((part) => part !== null && part !== "").join(", "),
      };
    },

    refreshAlbum: async (itemId): Promise<void> => {
      await loadAlbum(editionDeps(), itemId, { urgent: true });
    },

    listEditions: async (itemId): Promise<readonly Edition[]> => {
      const item = library.findItemById(itemId);
      if (item === null) {
        return [];
      }
      const editions = await musicbrainz().listEditions(item.providerId, { urgent: true });
      return editions;
    },

    pinEdition: async (itemId, editionId): Promise<boolean> => {
      const item = library.findItemById(itemId);
      if (item === null || music.findAlbum(itemId) === null) {
        return false;
      }
      const editions = await musicbrainz().listEditions(item.providerId, { urgent: true });
      const edition = editions.find((entry) => entry.id === editionId);
      if (edition === undefined) {
        return false;
      }
      await pinEdition(editionDeps(), itemId, edition);
      return true;
    },

    unpinEdition: async (itemId): Promise<void> => {
      music.unpinEdition(itemId);
      await loadAlbum(editionDeps(), itemId, { urgent: true });
    },

    deleteAlbum: async (itemId, deleteFiles): Promise<boolean> => {
      if (music.findAlbum(itemId) === null) {
        return false;
      }
      const paths = deleteFiles
        ? mediaFiles.findMediaFilesByItem(itemId).map((file) => file.path)
        : [];
      if (deleteFiles) {
        // Torrent first: the library files are links to the same data.
        await context.downloadsService.deleteForItem(itemId, true);
        for (const file of paths) {
          try {
            unlinkSync(file);
          } catch {
            // The file is already gone.
          }
        }
        for (const folder of new Set(paths.map((file) => path.dirname(file)))) {
          removeAlbumFolder(folder);
        }
      }
      const deleted = library.deleteItem(itemId);
      if (paths.length > 0) {
        context.publish?.("media.deleted", { itemId, paths });
      }
      return deleted;
    },

    loadMissing: async (limit): Promise<number> => {
      const missing = music
        .listAlbums()
        .filter((album) => album.editionId === null)
        .slice(0, limit);
      let loaded = 0;
      for (const { itemId } of missing) {
        try {
          // eslint-disable-next-line no-await-in-loop -- MusicBrainz takes one request at a time
          await loadAlbum(editionDeps(), itemId);
          loaded += isMissing(itemId) ? 0 : 1;
        } catch (error) {
          logger.error("album details not read", { itemId, error: messageOf(error) });
        }
      }
      return loaded;
    },

    settled: async (): Promise<void> => {
      await background;
    },
  };
}
