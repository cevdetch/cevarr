import type { LibraryModule } from "../../core/libraries";
import type { TvDeps } from "../../core/modules";
import { absoluteNumbers, coordinateKey, matchTvdbEpisodes, translateEpisode } from "../../core/metadata/mapping";
import { parseRelease } from "../../core/releases/parser";
import type { TvdbEpisode } from "../../core/metadata/tvdb";
import type { EpisodeDetails, ItemTitle } from "../../core/metadata/types";
import { episodeState } from "../../core/releases/episode-state";
import type { EpisodeState } from "../../core/releases/episode-state";
import { createWanted } from "../../core/releases/wanted";
import type { Wanted } from "../../core/releases/wanted";
import type { ItemRow } from "../../core/library/repository";
import type { MediaFileRow } from "../../core/import/types";
import { createMediaFilesRepository } from "../../core/import/repository";

export interface SeasonDetail {
  readonly id: number;
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string;
  readonly monitored: boolean;
  readonly episodes: readonly EpisodeDetail[];
  readonly onDiskCount: number;
  readonly missingCount: number;
  /** Whether the episode list starts out open. */
  readonly open: boolean;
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
  readonly state: EpisodeState;
  readonly files: readonly {
    readonly id: number;
    readonly relativePath: string;
    readonly quality: string | null;
    readonly size: number;
  }[];
}

export interface UnplacedFile {
  readonly id: number;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
}

export interface SeriesDetail {
  readonly item: {
    readonly id: number;
    readonly module: string;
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
  /** Numbered seasons in order, then the specials. */
  readonly seasons: readonly SeasonDetail[];
  /** Files that name no known episode. */
  readonly unplacedFiles: readonly UnplacedFile[];
  /** Files set to hold no episode. */
  readonly asideFiles: readonly UnplacedFile[];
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
    readonly episodeId: number | null;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

export interface TvService {
  readonly moduleId: LibraryModule;
  /** `today` is the day, YYYY-MM-DD, that air dates are read against. */
  readonly getSeriesDetail: (itemId: number, today: string) => SeriesDetail | null;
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
    readonly firstAirDate?: string | null;
    readonly originalLanguage?: string | null;
    readonly titles?: readonly ItemTitle[];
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
        readonly runtime?: number | null;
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
  /** The season id; null, with nothing changed, when the series has no such season. */
  readonly toggleSeasonMonitor: (itemId: number, seasonId: number, monitored: boolean) => number | null;
  /** The episode's season id; null, with nothing changed, when the series has no such episode. */
  readonly toggleEpisodeMonitor: (itemId: number, episodeId: number, monitored: boolean) => number | null;
  readonly refreshSeriesMetadata: (itemId: number) => Promise<void>;
  readonly grabSeries: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
    readonly against?: string;
    readonly replaceBetter?: boolean;
  }) => Promise<void>;
  /**
   * Assemble TMDB seasons + episodes for a series with the TVDB numbering
   * overlay applied. Used by the add flow and by metadata refresh. A season
   * is monitored unless `seasonMonitored` says otherwise for its number.
   */
  readonly buildSeriesSeasons: (
    providerId: string,
    seasonMonitored?: ReadonlyMap<number, boolean>,
  ) => Promise<{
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
        readonly runtime?: number | null;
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

function needsAction({ state }: EpisodeDetail): boolean {
  return state === "missing" || state === "downloading";
}

/** The series of one library. */
export function createTvService(context: TvDeps, module: LibraryModule = "tv"): TvService {
  const { db, library, releases, downloads, metadata, tvdb } = context;
  const mediaFiles = createMediaFilesRepository(db);

  /**
   * TheTVDB's episodes by the "season:episode" of the TMDB episode they match,
   * empty when it is not set up, does not know the series or does not answer.
   * TMDB's external ids carry the TVDB series id.
   */
  async function tvdbOverlay(
    providerId: string,
    episodes: readonly EpisodeDetails[],
  ): Promise<{ readonly tvdbId: number | null; readonly mapping: ReadonlyMap<string, TvdbEpisode> }> {
    let tvdbId: number | null = null;
    if (tvdb?.configured === true) {
      try {
        ({ tvdbId } = await metadata.getSeriesExternalIds(providerId));
        if (tvdbId !== null) {
          return { tvdbId, mapping: matchTvdbEpisodes(episodes, await tvdb.getSeriesEpisodes(tvdbId)) };
        }
      } catch (error) {
        // The overlay only refines numbering; TMDB data stands without it.
        context.logger.warn("tvdb overlay unavailable", {
          providerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { tvdbId, mapping: new Map() };
  }

  /**
   * Build the season/episode inputs for a series from TMDB, applying the
   * TVDB numbering overlay when a TVDB client is configured and TMDB knows
   * the series' TVDB id. Season 0 (specials) is skipped, as before.
   * Episodes stay monitored in an unmonitored season, which keeps them from
   * being searched, so that monitoring the season later is enough.
   * `earlierNumbers` are absolute numbers TheTVDB gave before, by
   * "season:episode"; they stand while it does not answer.
   */
  async function buildSeriesSeasons(
    providerId: string,
    seasonMonitored: ReadonlyMap<number, boolean> = new Map(),
    earlierNumbers: ReadonlyMap<string, number> = new Map(),
  ): Promise<{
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
        readonly runtime?: number | null;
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

    const { tvdbId, mapping: tvdbMapping } = await tvdbOverlay(providerId, episodesBySeason.flat());
    const tvdbNumbers = new Map(
      [...tvdbMapping].flatMap(([key, { absoluteNumber }]) =>
        absoluteNumber === null ? [] : [[key, absoluteNumber] as const],
      ),
    );
    const unanswered = tvdb?.configured === true && tvdbMapping.size === 0;
    const absolute = absoluteNumbers(episodesBySeason.flat(), unanswered ? earlierNumbers : tvdbNumbers);

    const seasons = activeSeasons.map((season, index) => {
      const episodeDetails = episodesBySeason[index] ?? [];
      return {
        seasonNumber: season.seasonNumber,
        title: season.title,
        overview: season.overview,
        posterPath: season.posterPath ?? "",
        monitored: seasonMonitored.get(season.seasonNumber) ?? true,
        episodes: episodeDetails.map((episode) => {
          const key = coordinateKey(episode.seasonNumber, episode.episodeNumber);
          const mapped = tvdbMapping.get(key);
          return {
            episodeNumber: episode.episodeNumber,
            absoluteNumber: absolute.get(key) ?? null,
            title: episode.title,
            airDate: episode.airDate,
            runtime: episode.runtime,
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

  /** The seasons with their episodes, in the order the page lists them. */
  function seasonDetails({
    item,
    today,
    wanted,
    files,
  }: {
    readonly item: ItemRow;
    readonly today: string;
    readonly wanted: Wanted;
    readonly files: readonly MediaFileRow[];
  }): {
    readonly seasons: readonly SeasonDetail[];
    readonly unplacedFiles: readonly UnplacedFile[];
    readonly asideFiles: readonly UnplacedFile[];
  } {
    const states = wanted.releaseStates([item.id], today);
    const held = wanted.seriesFiles(item.id);
    const filesById = new Map(files.map((file) => [file.id, file]));
    const rows = library.findSeasonsBySeries(item.id);
    const episodeRows = library.findEpisodesBySeries(item.id);
    const listed = [
      ...rows.filter((season) => season.seasonNumber !== 0),
      ...rows.filter((season) => season.seasonNumber === 0),
    ].map((season) => {
      const episodes = episodeRows
        .filter((episode) => episode.seasonId === season.id)
        .map((episode): EpisodeDetail => ({
          id: episode.id,
          seasonId: episode.seasonId,
          episodeNumber: episode.episodeNumber,
          absoluteNumber: episode.absoluteNumber,
          title: episode.title,
          airDate: episode.airDate,
          overview: episode.overview,
          stillPath: episode.stillPath,
          monitored: episode.monitored,
          state: episodeState(states.episodes.get(episode.id), states.watched.has(episode.id), episode.airDate),
          files: (held.episodes.get(episode.id) ?? []).flatMap((id) => {
            const file = filesById.get(id);
            return file === undefined
              ? []
              : [{ id, relativePath: file.relativePath, quality: file.quality, size: file.size }];
          }),
        }));
      return { season, episodes };
    });

    // With nothing to act on, the newest season that has aired is shown; specials last.
    const aired = listed.filter(({ episodes }) =>
      episodes.some(({ airDate }) => airDate !== null && airDate !== "" && airDate <= today),
    );
    const newest = aired.findLast(({ season }) => season.seasonNumber !== 0) ?? aired.at(-1);
    const anyNeedsAction = listed.some(({ episodes }) => episodes.some((episode) => needsAction(episode)));

    const shown = (group: readonly { readonly id: number }[]): readonly UnplacedFile[] =>
      files
        .filter((file) => group.some(({ id }) => id === file.id))
        .map(({ id, relativePath, size, quality }) => ({ id, relativePath, size, quality }));

    return {
      seasons: listed.map(({ season, episodes }) => ({
        id: season.id,
        seasonNumber: season.seasonNumber,
        title: season.title,
        overview: season.overview,
        posterPath: season.posterPath,
        monitored: season.monitored,
        episodes,
        onDiskCount: episodes.filter((episode) => episode.state === "onDisk").length,
        missingCount: episodes.filter((episode) => episode.state === "missing").length,
        open: anyNeedsAction ? episodes.some((episode) => needsAction(episode)) : season.id === newest?.season.id,
      })),
      unplacedFiles: shown(held.unplaced),
      asideFiles: shown(held.aside),
    };
  }

  function findSeries(itemId: number): ItemRow | null {
    const item = library.findItemById(itemId);
    return item?.module === module && item.type === "series" ? item : null;
  }

  function getSeriesDetail(itemId: number, today: string): SeriesDetail | null {
    const item = findSeries(itemId);
    if (item === null) {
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
    const mediaFileRows = mediaFiles.findMediaFilesByItem(itemId);
    const wanted = createWanted({ db, settings: context.settings });
    const { seasons, unplacedFiles, asideFiles } = seasonDetails({
      item,
      today,
      wanted,
      files: mediaFileRows,
    });

    return {
      item: {
        id: item.id,
        module: item.module,
        title: item.title,
        year: item.year,
        overview: item.overview,
        posterPath: item.posterPath,
        monitor: item.monitor,
        rootFolderId: item.rootFolderId,
        folderPath: item.folderPath,
        status: wanted.statuses([itemId]).get(itemId) ?? "missing",
        provider: item.provider,
        providerId: item.providerId,
        qualityProfileId: qualityProfile === null ? null : qualityProfile.id,
      },
      series,
      seasons,
      unplacedFiles,
      asideFiles,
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
      history: downloads.listHistory({ itemId }).map((event) => ({
        id: event.id,
        episodeId: event.episodeId,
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
    readonly firstAirDate?: string | null;
    readonly originalLanguage?: string | null;
    readonly titles?: readonly ItemTitle[];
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
        readonly runtime?: number | null;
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
      module,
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
      originalLanguage: options.originalLanguage ?? null,
      ...(options.titles === undefined ? {} : { titles: options.titles }),
    });

    library.upsertSeries(created.id, {
      itemId: created.id,
      network: "",
      firstAirDate: options.firstAirDate ?? null,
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
          runtime: episode.runtime ?? null,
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
    const item = findSeries(itemId);
    if (item === null) {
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

  function toggleSeasonMonitor(itemId: number, seasonId: number, monitored: boolean): number | null {
    const owned =
      findSeries(itemId) !== null && library.findSeasonsBySeries(itemId).some((season) => season.id === seasonId);
    if (!owned) {
      return null;
    }
    library.updateSeasonMonitor(seasonId, monitored);
    return seasonId;
  }

  function toggleEpisodeMonitor(itemId: number, episodeId: number, monitored: boolean): number | null {
    const episode =
      findSeries(itemId) === null
        ? undefined
        : library.findEpisodesBySeries(itemId).find((row) => row.id === episodeId);
    if (episode === undefined) {
      return null;
    }
    library.updateEpisodeMonitor(episodeId, monitored);
    return episode.seasonId;
  }

  /** The stored absolute numbers of the episodes TheTVDB knows, by "season:episode". */
  function storedTvdbNumbers(itemId: number): Map<string, number> {
    const seasonNumbers = new Map(
      library.findSeasonsBySeries(itemId).map((season) => [season.id, season.seasonNumber]),
    );
    return new Map(
      library.findEpisodesBySeries(itemId).flatMap((episode) => {
        const seasonNumber = seasonNumbers.get(episode.seasonId);
        return seasonNumber === undefined || episode.tvdbEpisodeId === null || episode.absoluteNumber === null
          ? []
          : [[coordinateKey(seasonNumber, episode.episodeNumber), episode.absoluteNumber] as const];
      }),
    );
  }

  async function refreshSeriesMetadata(itemId: number): Promise<void> {
    const item = findSeries(itemId);
    if (item === null) {
      return;
    }

    const details = await metadata.getSeries(item.providerId);
    library.upsertItem({
      module: item.module,
      type: item.type,
      title: details.name,
      sortTitle: details.name,
      year: details.firstAirDate === null ? null : new Date(details.firstAirDate).getUTCFullYear(),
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

    // Seasons + episodes (with the TVDB overlay when configured) come from
    // the shared builder so add and refresh store the same shape.
    const { tvdbId, seasons } = await buildSeriesSeasons(item.providerId, undefined, storedTvdbNumbers(itemId));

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
    readonly against?: string;
    readonly replaceBetter?: boolean;
  }): Promise<void> {
    // Release titles use TVDB numbering; translate to the stored (TMDB)
    // episode before grabbing so the download links to the right episode.
    const parsed = parseRelease(options.releaseTitle);
    let episodeId: number | null = null;
    if (parsed.season !== null && parsed.episode !== null) {
      const episodes = library.findEpisodesBySeries(options.itemId);
      const seasonNumbers = new Map(
        library.findSeasonsBySeries(options.itemId).map((season) => [season.id, season.seasonNumber]),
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

  return {
    moduleId: module,
    getSeriesDetail,
    addSeries,
    updateSeries,
    toggleSeasonMonitor,
    toggleEpisodeMonitor,
    refreshSeriesMetadata,
    grabSeries,
    buildSeriesSeasons,
  };
}
