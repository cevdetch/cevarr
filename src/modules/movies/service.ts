import type { MoviesDeps } from "../../core/modules";
import type { FindItemsOptions, FindItemsResult } from "../../core/library/repository";
import { createMediaFilesRepository } from "../../core/import/repository";
import { grabIfStillWanted } from "../../core/downloads/automatic-grab";
import { releaseGuid } from "../../core/releases/grab-decision";
import { unlinkSync } from "node:fs";

export interface MovieDetail {
  readonly item: {
    readonly id: number;
    readonly title: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    readonly folderPath: string;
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

export interface MovieService {
  readonly moduleId: "movies";
  readonly listMovies: (options: {
    readonly filter?: "all" | "monitored" | "missing" | "downloading" | "available";
    readonly query?: string | null;
    readonly limit: number;
    readonly offset: number;
  }) => FindItemsResult;
  readonly getMovieDetail: (itemId: number) => MovieDetail | null;
  readonly updateMovie: (options: {
    readonly itemId: number;
    readonly monitor?: boolean;
    readonly rootFolderId?: number | null;
    readonly qualityProfileId?: number | null;
  }) => void;
  readonly deleteMovie: (options: {
    readonly itemId: number;
    readonly deleteFiles?: boolean;
  }) => Promise<boolean>;
  readonly refreshMovieMetadata: (itemId: number) => Promise<void>;
  readonly grabMovie: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
  }) => Promise<void>;
  readonly autoSearchMovie: (itemId: number) => Promise<AutoSearchResult>;
  readonly deriveItemStatus: (itemId: number) => string;
}

export function createMovieService(context: MoviesDeps): MovieService {
  const { db, library, releases, downloads, metadata, seenReleases, grabDecision } = context;
  const mediaFiles = createMediaFilesRepository(db);

  function listMovies(options: {
    readonly filter?: "all" | "monitored" | "missing" | "downloading" | "available";
    readonly query?: string | null;
    readonly limit: number;
    readonly offset: number;
  }): FindItemsResult {
    const { filter: rawFilter, query, limit, offset } = options;
    const findOptions: FindItemsOptions = {
      module: "movies",
      type: "movie",
      limit,
      offset,
      query: query === undefined ? null : query,
    };
    const filter = rawFilter ?? "all";
    const filterStatus: Readonly<
      Partial<
        Record<
          "all" | "monitored" | "missing" | "downloading" | "available",
          {
            readonly monitor?: boolean;
            readonly status?: string;
          }
        >
      >
    > = {
      all: {},
      monitored: { monitor: true },
      missing: { status: "missing" },
      downloading: { status: "downloading" },
      available: { status: "available" },
    };
    for (const [key, value] of Object.entries(filterStatus)) {
      if (key === filter && value !== undefined) {
        if (value.monitor !== undefined) {
          findOptions.monitor = value.monitor;
        }
        if (value.status !== undefined) {
          findOptions.status = value.status;
        }
        break;
      }
    }
    const page = library.findItems(findOptions);
    // The stored items.status is only updated on import; overlay the derived
    // status so the list shows downloading/wanted correctly between polls.
    if (filter === "all" || filter === "monitored") {
      const items = page.items.map((entry) => {
        const hasMedia = mediaFiles.findMediaFilesByItem(entry.id).length > 0;
        const inFlight = downloads
          .listDownloadsByItem(entry.id)
          .some((row) => ["grabbed", "downloading", "completed"].includes(row.status));
        let status = "missing";
        if (hasMedia) {
          status = "available";
        } else if (inFlight) {
          status = "downloading";
        } else if (entry.monitor) {
          status = "wanted";
        }
        return { ...entry, status };
      });
      return { ...page, items };
    }
    return page;
  }

  function getMovieDetail(itemId: number): MovieDetail | null {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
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
    const mediaFileRows = mediaFiles.findMediaFilesByItem(itemId);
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
        folderPath: item.folderPath,
        status: item.status,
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
    if (item === null || item.module !== "movies" || item.type !== "movie") {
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

  async function deleteMovie(options: {
    readonly itemId: number;
    readonly deleteFiles?: boolean;
  }): Promise<boolean> {
    const { itemId, deleteFiles = false } = options;
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
      return false;
    }

    const paths = deleteFiles
      ? mediaFiles.findMediaFilesByItem(itemId).map((file) => file.path)
      : [];
    if (deleteFiles) {
      // Torrent files first: the library copies are hardlinks to the same
      // inodes, so qBittorrent deleting its copy drops one link and our
      // unlink below drops the last one.
      await context.downloadsService.deleteForItem(itemId, true);
      for (const path of paths) {
        try {
          unlinkSync(path);
        } catch {
          // File may already be missing; deleteItem still clears the row.
        }
      }
    }

    const deleted = library.deleteItem(itemId);
    if (paths.length > 0) {
      context.publish?.("media.deleted", { itemId, paths });
    }
    return deleted;
  }

  async function refreshMovieMetadata(itemId: number): Promise<void> {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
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
      status: item.status,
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
    if (item === null || item.module !== "movies" || item.type !== "movie") {
      return { grabbed: false, releaseTitle: null, reason: "Movie not found." };
    }

    if (grabDecision.wantedTargets(itemId).length === 0) {
      return { grabbed: false, releaseTitle: null, reason: "Nothing wanted for this movie." };
    }

    const query = item.year === null ? item.title : `${item.title} ${String(item.year)}`;
    let found;
    try {
      found = await context.indexers.search({ query, mediaType: "movies" });
    } catch (error) {
      context.logger.error("movie indexer search failed", {
        itemId,
        query,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        grabbed: false,
        releaseTitle: null,
        reason: "Search failed.",
      };
    }

    if (found.length === 0) {
      return {
        grabbed: false,
        releaseTitle: null,
        reason: "No indexer returned releases for this movie.",
      };
    }

    // Mark every candidate as seen so the delay window can measure how long a
    // below-cutoff release has been available.
    if (seenReleases !== undefined) {
      const indexerRows = context.indexers.enabled();
      for (const release of found) {
        const indexerId = indexerRows.find((row) => row.name === release.indexer)?.id;
        if (indexerId !== undefined) {
          seenReleases.mark(indexerId, releaseGuid(release));
        }
      }
    }

    const { grabs, held } = grabDecision.plan("movies", found, { itemId });
    const [planned] = grabs;
    if (planned === undefined) {
      const [waiting] = held;
      return {
        grabbed: false,
        releaseTitle: null,
        reason:
          waiting === undefined
            ? "No release met the quality profile."
            : `Below-cutoff release available; waiting ${String(waiting.delayMinutes)} min for a better one.`,
      };
    }
    const { release } = planned;

    try {
      const grabbed = await grabIfStillWanted(
        { grabDecision, downloadsService: context.downloadsService },
        planned,
      );
      if (grabbed === null) {
        return { grabbed: false, releaseTitle: null, reason: "Nothing wanted for this movie." };
      }
      return { grabbed: true, releaseTitle: grabbed.title, reason: null };
    } catch (error) {
      context.logger.error("movie grab failed", {
        itemId,
        title: release.title,
        indexer: release.indexer,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        grabbed: false,
        releaseTitle: null,
        reason: "Grab failed.",
      };
    }
  }

  function deriveItemStatus(itemId: number): string {
    return library.deriveItemStatus(itemId, "movies", "movie");
  }

  return {
    moduleId: "movies",
    listMovies,
    getMovieDetail,
    updateMovie,
    deleteMovie,
    refreshMovieMetadata,
    grabMovie,
    autoSearchMovie,
    deriveItemStatus,
  };
}
