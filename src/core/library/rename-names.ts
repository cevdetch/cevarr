import type { Database } from "bun:sqlite";
import path from "node:path";
import { createBooksRepository } from "../books/repository";
import { albumTrackName } from "../import/album-name";
import { ImportWaitsError } from "../import/audio/album";
import { naturalOrder } from "../import/books/collect";
import { bookFilePaths } from "../import/books/folder";
import type { PlannedBookPath } from "../import/books/folder";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { inOrder, namesQuality, videoName } from "../import/video-name";
import type { HeldEpisodes } from "../import/video-name";
import { LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import { createMusicRepository } from "../music/repository";
import { rootOf, rootsOf } from "./move";
import { createLibraryRepository } from "./repository";
import type { ItemRow } from "./repository";
import { createVersionsRepository } from "./versions";

export const NO_EPISODE = "It is not linked to an episode.";
export const NO_TRACK = "It is not linked to a track.";
const NO_ALBUM = "Its album details are not in the library.";
const NO_BOOK = "Its book details are not in the library.";
const MANY_TRACKS = "It is linked to more than one track.";
const NO_QUALITY = "Its quality is not known, and the name would say so.";

export interface NamerInput {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly template: string | null;
}

export type FileNameResult = { readonly name: string } | { readonly reason: string };
export type FileNamer = (file: MediaFileRow) => FileNameResult;

function videoNamer(db: Database, { item, module, template }: NamerInput): FileNamer {
  const library = createLibraryRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  const versions = new Map(
    createVersionsRepository(db)
      .ofItems([item.id])
      .map(({ id, name }) => [id, name]),
  );
  const hasEpisodes = libraryFor(module).wantedAs === "episodes";
  const rows = hasEpisodes ? library.findEpisodesBySeries(item.id) : [];
  const episodes = new Map(rows.map((episode) => [episode.id, episode]));
  const seasons = hasEpisodes ? library.findSeasonsBySeries(item.id) : [];
  const seasonNumbers = new Map(seasons.map((season) => [season.id, season.seasonNumber]));

  function heldBy(file: MediaFileRow): HeldEpisodes | null {
    const linked = mediaFiles.findEpisodeIds(file.id).flatMap((id) => episodes.get(id) ?? []);
    const [first, ...rest] = inOrder(linked, seasonNumbers);
    return first === undefined
      ? null
      : { linked: [first, ...rest], seasonNumber: seasonNumbers.get(first.seasonId) ?? 0 };
  }

  return (file) => {
    const held = heldBy(file);
    if (hasEpisodes && held === null) {
      return { reason: NO_EPISODE };
    }
    if ((file.quality ?? "") === "" && namesQuality(module, template)) {
      return { reason: NO_QUALITY };
    }
    const name = videoName({
      item,
      module,
      episodes: held,
      quality: file.quality,
      extension: path.extname(file.path).slice(1),
      template,
      version: file.versionId === null ? null : (versions.get(file.versionId) ?? null),
    });
    return { name };
  };
}

function musicNamer(db: Database, item: ItemRow): FileNamer {
  const music = createMusicRepository(db);
  const album = music.findAlbum(item.id);
  const tracks = album === null ? [] : music.listTracks(item.id);
  const trackById = new Map(tracks.map((track) => [track.id, track]));
  const discTotal = new Set(tracks.map((track) => track.disc)).size;
  const artist = album === null ? "" : (music.findArtist(album.artistId)?.name ?? album.artistCredit);
  const trackIdsOf = db.query<{ track_id: number }, [number]>(
    "SELECT track_id FROM track_files WHERE media_file_id = ? ORDER BY track_id",
  );

  return (file) => {
    if (album === null) {
      return { reason: NO_ALBUM };
    }
    const linked = trackIdsOf.all(file.id);
    if (linked.length === 0) {
      return { reason: NO_TRACK };
    }
    if (linked.length > 1) {
      return { reason: MANY_TRACKS };
    }
    const [first] = linked;
    const track = first === undefined ? undefined : trackById.get(first.track_id);
    if (track === undefined) {
      return { reason: NO_TRACK };
    }
    return {
      name: albumTrackName({
        item,
        artist,
        title: track.title,
        disc: track.disc,
        discTotal,
        track: track.position,
        quality: file.quality,
        extension: path.extname(file.path).slice(1),
      }),
    };
  };
}

function byNaturalOrder(left: MediaFileRow, right: MediaFileRow): number {
  return naturalOrder.compare(left.relativePath, right.relativePath) || (left.path < right.path ? -1 : 1);
}

interface BookRootInput {
  readonly db: Database;
  readonly books: ReturnType<typeof createBooksRepository>;
  readonly item: ItemRow;
  readonly root: string;
  readonly extra?: readonly PlannedBookPath[];
}

function resolveBookNames(input: BookRootInput, extensions: readonly string[]): readonly string[] | string {
  try {
    return (
      bookFilePaths(input.db, input.books, {
        item: input.item,
        root: input.root,
        extensions,
        extra: input.extra,
      }) ?? NO_BOOK
    );
  } catch (error) {
    if (!(error instanceof ImportWaitsError)) {
      throw error;
    }
    return error.message;
  }
}

function planEbookRoot(
  input: BookRootInput,
  ordered: readonly MediaFileRow[],
  planned: Map<string, FileNameResult>,
): void {
  for (const row of ordered) {
    const extension = path.extname(row.path).slice(1).toLowerCase();
    const result = resolveBookNames(input, [extension]);
    const name = typeof result === "string" ? undefined : result[0];
    planned.set(row.path, name === undefined ? { reason: typeof result === "string" ? result : NO_BOOK } : { name });
  }
}

function planAudiobookRoot(
  input: BookRootInput,
  ordered: readonly MediaFileRow[],
  planned: Map<string, FileNameResult>,
): void {
  const extensions = ordered.map((row) => path.extname(row.path).slice(1).toLowerCase());
  const result = resolveBookNames(input, extensions);
  if (typeof result === "string") {
    for (const row of ordered) {
      planned.set(row.path, { reason: result });
    }
    return;
  }
  for (const [index, row] of ordered.entries()) {
    const name = result[index];
    planned.set(row.path, name === undefined ? { reason: NO_BOOK } : { name });
  }
}

function bookNamer(
  db: Database,
  {
    item,
    media,
    rows,
    extra,
  }: {
    readonly item: ItemRow;
    readonly media: LibraryDefinition["media"];
    readonly rows: readonly MediaFileRow[];
    readonly extra?: readonly PlannedBookPath[];
  },
): FileNamer {
  const books = createBooksRepository(db);
  const roots = rootsOf(db, LIBRARY_MODULES);
  const groups = Map.groupBy(rows, (row) => rootOf(roots, row.path));
  const planned = new Map<string, FileNameResult>();
  for (const [root, group] of groups) {
    if (root === null) {
      continue;
    }
    const ordered = group.toSorted(byNaturalOrder);
    const rootInput: BookRootInput = { db, books, item, root, extra };
    if (media === "text") {
      planEbookRoot(rootInput, ordered, planned);
    } else {
      planAudiobookRoot(rootInput, ordered, planned);
    }
  }
  return (file) => planned.get(file.path) ?? { reason: NO_BOOK };
}

/** Finds the name each listed file of a title would get, below its root folder. */
export function renameNamer(
  db: Database,
  input: NamerInput,
  { rows, extra }: { readonly rows: readonly MediaFileRow[]; readonly extra?: readonly PlannedBookPath[] },
): FileNamer {
  const { media } = libraryFor(input.module);
  if (media === "audio") {
    return musicNamer(db, input.item);
  }
  return media === "text" || media === "speech"
    ? bookNamer(db, { item: input.item, media, rows, extra })
    : videoNamer(db, input);
}
