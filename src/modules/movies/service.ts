import { libraryFor } from "../../core/libraries";
import type { MovieDetails } from "../../core/metadata/types";
import type { MoviesDeps } from "../../core/modules";
import { createWanted } from "../../core/releases/wanted";
import { createMediaFilesRepository } from "../../core/import/repository";
import { searchAndGrab } from "../../core/search-and-grab";

export interface MovieDetail {
  readonly item: {
    readonly id: number;
    readonly title: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    /** Where new files go; null when the item has no root folder. */
    readonly rootFolder: string | null;
    readonly status: string;
    readonly provider: string;
    readonly providerId: string;
    readonly qualityProfileId: number | null;
  };
  readonly movie: {
    readonly runtime: number | null;
    readonly releaseDate: string | null;
    readonly studio: string;
    readonly certification: string;
  } | null;
  readonly qualityProfile: {
    readonly id: number;
    readonly name: string;
    readonly qualities: readonly { readonly resolution: string; readonly source: string }[];
    readonly cutoff: number;
  } | null;
  readonly mediaFiles: readonly {
    readonly id: number;
    readonly path: string;
    readonly relativePath: string;
    readonly size: number;
    readonly quality: string | null;
    readonly importedAt: string;
    /** Null for a file of the movie's own version. */
    readonly versionId: number | null;
  }[];
  readonly history: readonly {
    readonly id: number;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

export interface AutoSearchResult {
  readonly grabbed: boolean;
  readonly releaseTitle: string | null;
  readonly reason: string | null;
}

export interface AddMovieOptions {
  readonly title: string;
  readonly year: number | null;
  readonly monitor: boolean;
  readonly rootFolderId: number | null;
  /** Left as it is when null. */
  readonly qualityProfileId: number | null;
}

export interface MovieService {
  readonly moduleId: "movies";
  /** Adds the movie, or updates the one with its number, and returns the item. */
  readonly addMovie: (movie: MovieDetails, options: AddMovieOptions) => number;
  readonly getMovieDetail: (itemId: number) => MovieDetail | null;
  readonly updateMovie: (options: {
    readonly itemId: number;
    readonly monitor?: boolean;
    readonly rootFolderId?: number | null;
    readonly qualityProfileId?: number | null;
  }) => void;
  readonly refreshMovieMetadata: (itemId: number) => Promise<void>;
  readonly grabMovie: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
  }) => Promise<void>;
  readonly autoSearchMovie: (itemId: number) => Promise<AutoSearchResult>;
}

export function createMovieService(context: MoviesDeps): MovieService {
  const { db, library, releases, downloads, metadata } = context;
  const mediaFiles = createMediaFilesRepository(db);

  function getMovieDetail(itemId: number): MovieDetail | null {
    const item = library.findItemById(itemId);
    if (item?.module !== "movies" || item.type !== "movie") {
      return null;
    }

    const movieRow = db
      .prepare<
        {
          runtime: number | null;
          release_date: string | null;
          studio: string;
          certification: string;
        },
        [number]
      >(`SELECT runtime, release_date, studio, certification FROM movies WHERE item_id = ?`)
      .get(itemId);
    const movie =
      movieRow === null || movieRow === undefined
        ? null
        : {
            runtime: movieRow.runtime,
            releaseDate: movieRow.release_date,
            studio: movieRow.studio,
            certification: movieRow.certification,
          };

    const qualityProfile = releases.findItemQualityProfile(itemId);
    // The movie's own version first, then the further ones as they were added.
    const mediaFileRows = mediaFiles
      .findMediaFilesByItem(itemId)
      .toSorted((left, right) => (left.versionId ?? 0) - (right.versionId ?? 0));
    const historyRows = downloads.listHistory({ itemId });

    return {
      item: {
        id: item.id,
        title: item.title,
        year: item.year,
        overview: item.overview,
        posterPath: item.posterPath,
        monitor: item.monitor,
        rootFolderId: item.rootFolderId,
        rootFolder: library.findRootFolders(item.module).find(({ id }) => id === item.rootFolderId)?.path ?? null,
        status: createWanted({ db, settings: context.settings }).statuses([itemId]).get(itemId) ?? "missing",
        provider: item.provider,
        providerId: item.providerId,
        qualityProfileId: qualityProfile === null ? null : qualityProfile.id,
      },
      movie,
      qualityProfile:
        qualityProfile === null
          ? null
          : {
              id: qualityProfile.id,
              name: qualityProfile.name,
              qualities: qualityProfile.qualities,
              cutoff: qualityProfile.cutoff,
            },
      mediaFiles: mediaFileRows.map((file) => ({
        id: file.id,
        path: file.path,
        relativePath: file.relativePath,
        size: file.size,
        quality: file.quality,
        importedAt: file.importedAt,
        versionId: file.versionId,
      })),
      history: historyRows.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        data: event.data,
        createdAt: event.createdAt,
      })),
    };
  }

  function updateMovie(options: {
    readonly itemId: number;
    readonly monitor?: boolean;
    readonly rootFolderId?: number | null;
    readonly qualityProfileId?: number | null;
  }): void {
    const { itemId } = options;
    const item = library.findItemById(itemId);
    if (item?.module !== "movies" || item.type !== "movie") {
      return;
    }

    if (options.monitor !== undefined) {
      library.updateItemMonitor(itemId, options.monitor);
    }
    if (options.rootFolderId !== undefined) {
      library.updateItemRootFolder(itemId, options.rootFolderId);
    }
    if (options.qualityProfileId !== undefined) {
      releases.setItemQualityProfile(itemId, options.qualityProfileId);
    }
  }

  async function refreshMovieMetadata(itemId: number): Promise<void> {
    const item = library.findItemById(itemId);
    if (item?.module !== "movies" || item.type !== "movie") {
      return;
    }

    const details = await metadata.getMovie(item.providerId);
    library.upsertItem({
      module: item.module,
      type: item.type,
      title: details.title,
      sortTitle: details.title,
      year: details.year,
      overview: details.overview,
      posterPath: details.posterPath ?? "",
      provider: item.provider,
      providerId: item.providerId,
      monitor: item.monitor,
      rootFolderId: item.rootFolderId,
      folderPath: item.folderPath,
      originalLanguage: details.originalLanguage,
      titles: details.titles,
    });
    library.upsertMovie(itemId, {
      itemId,
      runtime: details.runtime,
      releaseDate: details.releaseDate,
      studio: details.studio,
      certification: details.certification,
    });
  }

  async function grabMovie(options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
  }): Promise<void> {
    await context.downloadsService.grab(options);
  }

  async function autoSearchMovie(itemId: number): Promise<AutoSearchResult> {
    const item = library.findItemById(itemId);
    if (item?.module !== "movies" || item.type !== "movie") {
      return { grabbed: false, releaseTitle: null, reason: "Movie not found." };
    }

    const result = await searchAndGrab(context, { module: "movies", item });
    const { grabbed, releaseTitle, message } = result;
    return { grabbed, releaseTitle, reason: grabbed ? null : message };
  }

  function addMovie(movie: MovieDetails, options: AddMovieOptions): number {
    const { title, year, monitor, rootFolderId, qualityProfileId } = options;
    const existing = library.findItemByProvider("tmdb", movie.id, libraryFor("movies").itemType);
    if (existing !== null) {
      library.updateItemRootFolder(existing.id, rootFolderId);
      library.updateItemMonitor(existing.id, monitor);
    }
    const { id: itemId } =
      existing ??
      library.upsertItem({
        module: "movies",
        type: "movie",
        title,
        sortTitle: title,
        year,
        overview: movie.overview,
        posterPath: movie.posterPath ?? "",
        provider: "tmdb",
        providerId: movie.id,
        monitor,
        rootFolderId,
        folderPath: "",
        originalLanguage: movie.originalLanguage,
        titles: movie.titles,
      });
    library.upsertMovie(itemId, {
      itemId,
      runtime: movie.runtime,
      releaseDate: movie.releaseDate,
      studio: movie.studio,
      certification: movie.certification,
    });
    if (qualityProfileId !== null) {
      releases.setItemQualityProfile(itemId, qualityProfileId);
    }
    return itemId;
  }

  return {
    moduleId: "movies",
    addMovie,
    getMovieDetail,
    updateMovie,
    refreshMovieMetadata,
    grabMovie,
    autoSearchMovie,
  };
}
