import type { ModuleContext } from "../../core/modules";
import type { FindItemsOptions, FindItemsResult } from "../../core/library/repository";
import { createMediaFilesRepository } from "../../core/import/repository";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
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
  }) => boolean;
  readonly refreshMovieMetadata: (itemId: number) => Promise<void>;
  readonly grabMovie: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
  }) => Promise<void>;
  readonly deriveItemStatus: (itemId: number) => string;
}

export function createMovieService(context: ModuleContext): MovieService {
  const { db, library, releases, downloads, metadata, settings } = context;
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
    return library.findItems(findOptions);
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

  function deleteMovie(options: {
    readonly itemId: number;
    readonly deleteFiles?: boolean;
  }): boolean {
    const { itemId, deleteFiles = false } = options;
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
      return false;
    }

    if (deleteFiles) {
      for (const file of mediaFiles.findMediaFilesByItem(itemId)) {
        try {
          db.prepare("DELETE FROM media_files WHERE id = ?").run(file.id);
          unlinkSync(file.path);
        } catch {
          // File may already be missing; continue cleaning up the database row.
        }
      }
    }

    return library.deleteItem(itemId);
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
  }): Promise<void> {
    const { itemId, releaseTitle, link } = options;
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
      return;
    }

    const clientIdRaw = settings.get("downloads.defaultClient");
    if (clientIdRaw === undefined) {
      throw new Error("No default download client configured.");
    }
    const clientId = Number(clientIdRaw);
    const clientRow = downloads.findDownloadClient(clientId);
    if (clientRow === null) {
      throw new Error(`Download client "${clientId}" not found.`);
    }

    const adapter = createQbittorrentAdapter({
      baseUrl: clientRow.baseUrl,
      username: clientRow.username,
      password: clientRow.password,
    });

    let clientHash: string;
    try {
      clientHash = await adapter.addTorrent({
        urls: link,
        category: "cevarr",
        savePath: null,
      });
    } catch (error) {
      throw new Error(
        `Failed to send to download client: ${error instanceof Error ? error.message : "unknown error"}.`,
        { cause: error },
      );
    }

    const existing = downloads.findDownloadByClientId(clientHash);
    if (existing !== null) {
      throw new Error("Release already grabbed.");
    }

    downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: clientRow.id,
      releaseTitle,
      clientId: clientHash,
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "grab",
      data: { clientId: clientHash, title: releaseTitle },
    });

    library.updateItemStatus(itemId, "downloading");
  }

  function deriveItemStatus(itemId: number): string {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "movies" || item.type !== "movie") {
      return "missing";
    }

    const mediaFileRows = mediaFiles.findMediaFilesByItem(itemId);
    if (mediaFileRows.length > 0) {
      return "available";
    }

    const itemDownloads = downloads.listDownloads({ itemId, status: "grabbed" });
    if (itemDownloads.length > 0) {
      return "downloading";
    }

    return item.monitor ? "wanted" : "missing";
  }

  return {
    moduleId: "movies",
    listMovies,
    getMovieDetail,
    updateMovie,
    deleteMovie,
    refreshMovieMetadata,
    grabMovie,
    deriveItemStatus,
  };
}
