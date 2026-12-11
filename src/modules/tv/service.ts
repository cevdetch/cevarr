import type { TvDeps } from "../../core/modules";
import { matchTvdbEpisodes, translateEpisode } from "../../core/metadata/mapping";
import { parseRelease } from "../../core/releases/parser";
import type { EpisodeDetails } from "../../core/metadata/types";
import type { FindItemsOptions, FindItemsResult } from "../../core/library/repository";
import { createMediaFilesRepository } from "../../core/import/repository";
import { unlinkSync } from "node:fs";

export interface SeasonDetail {
  readonly id: number;
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string;
  readonly monitored: boolean;
  readonly episodeCount: number;
  readonly monitoredEpisodeCount: number;
}

export interface EpisodeDetail {
  readonly id: number;
  readonly seasonId: number;
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly title: string;
  readonly airDate: string | null;
  readonly overview: string;
  readonly stillPath: string;
  readonly monitored: boolean;
}

export interface SeriesDetail {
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
  readonly series: {
    readonly itemId: number;
    readonly network: string;
    readonly firstAirDate: string | null;
    readonly status: string;
  } | null;
  readonly seasons: readonly SeasonDetail[];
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
    readonly episodeIds: readonly number[];
  }[];
  readonly history: readonly {
    readonly id: number;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

export interface TvService {
  readonly moduleId: "tv";
  readonly listSeries: (options: {
    readonly filter?: "all" | "monitored" | "missing" | "downloading" | "available";
    readonly query?: string | null;
    readonly limit: number;
    readonly offset: number;
  }) => FindItemsResult;
  readonly getSeriesDetail: (itemId: number) => SeriesDetail | null;
  readonly addSeries: (options: {
    readonly providerId: string;
    readonly title: string;
    readonly sortTitle: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    readonly qualityProfileId: number | null;
    readonly tvdbId?: number | null;
    readonly seasons: readonly {
      readonly seasonNumber: number;
      readonly title: string;
      readonly overview: string;
      readonly posterPath: string;
      readonly monitored: boolean;
      readonly episodes: readonly {
        readonly episodeNumber: number;
        readonly absoluteNumber: number | null;
        readonly title: string;
        readonly airDate: string | null;
        readonly overview: string;
        readonly stillPath: string;
        readonly monitored: boolean;
        readonly tvdbSeasonNumber?: number | null;
        readonly tvdbEpisodeNumber?: number | null;
        readonly tvdbEpisodeId?: number | null;
      }[];
    }[];
  }) => number;
  readonly updateSeries: (options: {
    readonly itemId: number;
    readonly monitor?: boolean;
    readonly rootFolderId?: number | null;
    readonly qualityProfileId?: number | null;
  }) => void;
  readonly toggleSeasonMonitor: (seasonId: number, monitored: boolean) => void;
  readonly toggleEpisodeMonitor: (episodeId: number, monitored: boolean) => void;
  readonly deleteSeries: (options: {
    readonly itemId: number;
    readonly deleteFiles?: boolean;
  }) => Promise<boolean>;
  readonly refreshSeriesMetadata: (itemId: number) => Promise<void>;
  readonly grabSeries: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
  }) => Promise<void>;
  readonly deriveItemStatus: (itemId: number) => string;
  /**
   * Assemble TMDB seasons + episodes for a series with the TVDB numbering
   * overlay applied. Used by the add flow and by metadata refresh.
   */
  readonly buildSeriesSeasons: (providerId: string) => Promise<{
    readonly tvdbId: number | null;
    readonly seasons: {
      readonly seasonNumber: number;
      readonly title: string;
      readonly overview: string;
      readonly posterPath: string;
      readonly monitored: boolean;
      readonly episodes: readonly {
        readonly episodeNumber: number;
        readonly absoluteNumber: number | null;
        readonly title: string;
        readonly airDate: string | null;
        readonly overview: string;
        readonly stillPath: string;
        readonly monitored: boolean;
        readonly tvdbSeasonNumber?: number | null;
        readonly tvdbEpisodeNumber?: number | null;
        readonly tvdbEpisodeId?: number | null;
      }[];
    }[];
  }>;
}

function unlinkSyncIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Ignore missing files.
  }
}

export function createTvService(context: TvDeps): TvService {
  const { db, library, releases, downloads, metadata, tvdb } = context;
  const mediaFiles = createMediaFilesRepository(db);

  /**
   * Build the season/episode inputs for a series from TMDB, applying the
   * TVDB numbering overlay when a TVDB client is configured and TMDB knows
   * the series' TVDB id. Season 0 (specials) is skipped, as before.
   */
  async function buildSeriesSeasons(providerId: string): Promise<{
    readonly tvdbId: number | null;
    readonly seasons: {
      readonly seasonNumber: number;
      readonly title: string;
      readonly overview: string;
      readonly posterPath: string;
      readonly monitored: boolean;
      readonly episodes: readonly {
        readonly episodeNumber: number;
        readonly absoluteNumber: number | null;
        readonly title: string;
        readonly airDate: string | null;
        readonly overview: string;
        readonly stillPath: string;
        readonly monitored: boolean;
        readonly tvdbSeasonNumber?: number | null;
        readonly tvdbEpisodeNumber?: number | null;
        readonly tvdbEpisodeId?: number | null;
      }[];
    }[];
  }> {
    const details = await metadata.getSeries(providerId);
    const activeSeasons = details.seasons.filter((season) => season.seasonNumber !== 0);

    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async provider call
    const fetchSeason = (seasonNumber: number): Promise<EpisodeDetails[]> =>
      metadata.getSeasonEpisodes(providerId, seasonNumber);
    const episodesBySeason = await Promise.all(
      // eslint-disable-next-line typescript/promise-function-async -- forwards to an async provider call
      activeSeasons.map((season) => fetchSeason(season.seasonNumber)),
    );

    // Resolve the TVDB overlay: TMDB external ids carry the TVDB series id;
    // when TVDB is configured, match its aired-order episodes onto TMDB's.
    let tvdbId: number | null = null;
    let tvdbMapping: ReadonlyMap<
      string,
      { id: number; seasonNumber: number; episodeNumber: number }
    > = new Map();
    if (tvdb?.configured === true) {
      const { tvdbId: resolvedTvdbId } = await metadata.getSeriesExternalIds(providerId);
      tvdbId = resolvedTvdbId;
      if (tvdbId !== null) {
        const tvdbEpisodes = await tvdb.getSeriesEpisodes(tvdbId);
        const allTmdbEpisodes = episodesBySeason.flat();
        tvdbMapping = matchTvdbEpisodes(allTmdbEpisodes, tvdbEpisodes);
      }
    }

    const seasons = activeSeasons.map((season, index) => {
      const episodeDetails = episodesBySeason[index] ?? [];
      return {
        seasonNumber: season.seasonNumber,
        title: season.title,
        overview: season.overview,
        posterPath: season.posterPath ?? "",
        monitored: true,
        episodes: episodeDetails.map((episode) => {
          const mapped = tvdbMapping.get(`${episode.seasonNumber}:${episode.episodeNumber}`);
          return {
            episodeNumber: episode.episodeNumber,
            absoluteNumber: episode.absoluteNumber,
            title: episode.title,
            airDate: episode.airDate,
            overview: episode.overview,
            stillPath: episode.stillPath ?? "",
            monitored: true,
            tvdbSeasonNumber: mapped?.seasonNumber ?? null,
            tvdbEpisodeNumber: mapped?.episodeNumber ?? null,
            tvdbEpisodeId: mapped?.id ?? null,
          };
        }),
      };
    });

    return { tvdbId, seasons };
  }

  function listSeries(options: {
    readonly filter?: "all" | "monitored" | "missing" | "downloading" | "available";
    readonly query?: string | null;
    readonly limit: number;
    readonly offset: number;
  }): FindItemsResult {
    const { filter: rawFilter, query, limit, offset } = options;
    const findOptions: FindItemsOptions = {
      module: "tv",
      type: "series",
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

  function getSeriesDetail(itemId: number): SeriesDetail | null {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "tv" || item.type !== "series") {
      return null;
    }

    const seriesRow = db
      .prepare<
        {
          network: string;
          first_air_date: string | null;
          status: string;
        },
        [number]
      >(`SELECT network, first_air_date, status FROM series WHERE item_id = ?`)
      .get(itemId);
    const series =
      seriesRow === null || seriesRow === undefined
        ? null
        : {
            itemId: item.id,
            network: seriesRow.network,
            firstAirDate: seriesRow.first_air_date,
            status: seriesRow.status,
          };

    const qualityProfile = releases.findItemQualityProfile(itemId);
    const seasonRows = library.findSeasonsBySeries(itemId);
    const seasons: SeasonDetail[] = [];
    for (const season of seasonRows) {
      const episodes = library
        .findEpisodesBySeries(itemId)
        .filter((episode) => episode.seasonId === season.id);
      seasons.push({
        id: season.id,
        seasonNumber: season.seasonNumber,
        title: season.title,
        overview: season.overview,
        posterPath: season.posterPath,
        monitored: season.monitored,
        episodeCount: episodes.length,
        monitoredEpisodeCount: episodes.filter((episode) => episode.monitored).length,
      });
    }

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
      series,
      seasons,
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
        episodeIds: [],
      })),
      history: historyRows.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        data: event.data,
        createdAt: event.createdAt,
      })),
    };
  }

  function addSeries(options: {
    readonly providerId: string;
    readonly title: string;
    readonly sortTitle: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    readonly qualityProfileId: number | null;
    readonly tvdbId?: number | null;
    readonly seasons: readonly {
      readonly seasonNumber: number;
      readonly title: string;
      readonly overview: string;
      readonly posterPath: string;
      readonly monitored: boolean;
      readonly episodes: readonly {
        readonly episodeNumber: number;
        readonly absoluteNumber: number | null;
        readonly title: string;
        readonly airDate: string | null;
        readonly overview: string;
        readonly stillPath: string;
        readonly monitored: boolean;
        readonly tvdbSeasonNumber?: number | null;
        readonly tvdbEpisodeNumber?: number | null;
        readonly tvdbEpisodeId?: number | null;
      }[];
    }[];
  }): number {
    const {
      providerId,
      title,
      sortTitle,
      year,
      overview,
      posterPath,
      monitor,
      rootFolderId,
      qualityProfileId,
      tvdbId,
      seasons,
    } = options;

    const created = library.upsertItem({
      module: "tv",
      type: "series",
      title,
      sortTitle,
      year,
      overview,
      posterPath,
      provider: "tmdb",
      providerId,
      monitor,
      rootFolderId: Number.isNaN(rootFolderId ?? 0) ? null : rootFolderId,
      folderPath: "",
      status: "wanted",
    });

    library.upsertSeries(created.id, {
      itemId: created.id,
      network: "",
      firstAirDate: null,
      status: "",
      tvdbId: tvdbId ?? null,
      seasons: seasons.map((season) => ({
        seasonNumber: season.seasonNumber,
        title: season.title,
        overview: season.overview,
        posterPath: season.posterPath,
        monitored: season.monitored,
        episodes: season.episodes.map((episode) => ({
          episodeNumber: episode.episodeNumber,
          absoluteNumber: episode.absoluteNumber,
          title: episode.title,
          airDate: episode.airDate,
          overview: episode.overview,
          stillPath: episode.stillPath,
          monitored: episode.monitored,
          tvdbSeasonNumber: episode.tvdbSeasonNumber ?? null,
          tvdbEpisodeNumber: episode.tvdbEpisodeNumber ?? null,
          tvdbEpisodeId: episode.tvdbEpisodeId ?? null,
        })),
      })),
    });

    if (!Number.isNaN(qualityProfileId ?? 0)) {
      releases.setItemQualityProfile(created.id, qualityProfileId);
    }

    return created.id;
  }

  function updateSeries(options: {
    readonly itemId: number;
    readonly monitor?: boolean;
    readonly rootFolderId?: number | null;
    readonly qualityProfileId?: number | null;
  }): void {
    const { itemId } = options;
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "tv" || item.type !== "series") {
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

  function toggleSeasonMonitor(seasonId: number, monitored: boolean): void {
    library.updateSeasonMonitor(seasonId, monitored);
  }

  function toggleEpisodeMonitor(episodeId: number, monitored: boolean): void {
    library.updateEpisodeMonitor(episodeId, monitored);
  }

  async function deleteSeries(options: {
    readonly itemId: number;
    readonly deleteFiles?: boolean;
  }): Promise<boolean> {
    const { itemId, deleteFiles = false } = options;
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "tv" || item.type !== "series") {
      return false;
    }

    if (deleteFiles) {
      // Torrent files first: the library copies are hardlinks to the same
      // inodes, so qBittorrent deleting its copy drops one link and our
      // unlink below drops the last one.
      await context.downloadsService.deleteForItem(itemId, true);
      for (const file of mediaFiles.findMediaFilesByItem(itemId)) {
        try {
          unlinkSyncIfExists(file.path);
        } catch {
          // File may already be missing; deleteItem still clears the row.
        }
      }
    }

    return library.deleteItem(itemId);
  }

  async function refreshSeriesMetadata(itemId: number): Promise<void> {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "tv" || item.type !== "series") {
      return;
    }

    const details = await metadata.getSeries(item.providerId);
    library.upsertItem({
      module: item.module,
      type: item.type,
      title: details.name,
      sortTitle: details.name,
      year: details.firstAirDate === null ? null : new Date(details.firstAirDate).getFullYear(),
      overview: details.overview,
      posterPath: details.posterPath ?? "",
      provider: item.provider,
      providerId: item.providerId,
      monitor: item.monitor,
      rootFolderId: item.rootFolderId,
      folderPath: item.folderPath,
      status: item.status,
    });

    // Seasons + episodes (with the TVDB overlay when configured) come from
    // the shared builder so add and refresh store the same shape.
    const { tvdbId, seasons } = await buildSeriesSeasons(item.providerId);

    library.upsertSeries(itemId, {
      itemId,
      network: "",
      firstAirDate: details.firstAirDate,
      status: "",
      tvdbId,
      seasons,
    });
  }

  async function grabSeries(options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
  }): Promise<void> {
    // Release titles use TVDB numbering; translate to the stored (TMDB)
    // episode before grabbing so the download links to the right episode.
    const parsed = parseRelease(options.releaseTitle);
    let episodeId: number | null = null;
    if (parsed.season !== null && parsed.episode !== null) {
      const episodes = library.findEpisodesBySeries(options.itemId);
      const seasonNumbers = new Map(
        library
          .findSeasonsBySeries(options.itemId)
          .map((season) => [season.id, season.seasonNumber]),
      );
      episodeId =
        translateEpisode({
          episodes,
          seasonNumbers,
          releaseSeason: parsed.season,
          releaseEpisode: parsed.episode,
        })?.id ?? null;
    }
    await context.downloadsService.grab({ ...options, episodeId });
  }

  function deriveItemStatus(itemId: number): string {
    const item = library.findItemById(itemId);
    if (item === null || item.module !== "tv" || item.type !== "series") {
      return "missing";
    }

    const mediaFileRows = mediaFiles.findMediaFilesByItem(itemId);
    if (mediaFileRows.length > 0) {
      return "available";
    }

    // Any download still in flight (grabbed/downloading/completed but not yet
    // imported) means the item is downloading, not wanted.
    const activeDownloads = downloads
      .listDownloadsByItem(itemId)
      .filter((row) => ["grabbed", "downloading", "completed"].includes(row.status));
    if (activeDownloads.length > 0) {
      return "downloading";
    }

    return item.monitor ? "wanted" : "missing";
  }

  return {
    moduleId: "tv",
    listSeries,
    getSeriesDetail,
    addSeries,
    updateSeries,
    toggleSeasonMonitor,
    toggleEpisodeMonitor,
    deleteSeries,
    refreshSeriesMetadata,
    grabSeries,
    deriveItemStatus,
    buildSeriesSeasons,
  };
}
