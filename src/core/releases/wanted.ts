/* eslint-disable import/max-dependencies -- the rule draws on library, files, downloads and profiles */
import type { Database } from "bun:sqlite";
import path from "node:path";
import { todayFor } from "../day";
import { createDownloadRepository } from "../downloads/repository";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, LIBRARY_MODULES, libraryFor, type LibraryModule } from "../libraries";
import type { EpisodeRow, ItemRow, LibraryRepository } from "../library/repository";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { filesStanding } from "./audio-standing";
import { translateEpisode } from "./matcher";
import { namedEpisodes, qualityOf } from "./parser";
import { defaultProfileFor, findQuality } from "./quality";
import { createReleasesRepository } from "./repository";
import { parseQualityFor, parseReleaseFor } from "./rules";
import type { QualityProfile, RankedRelease } from "./types";

/**
 * Wanted: monitored and missing. Missing: aired or released, and without a
 * file. Downloading: a file it lacks is in flight. Available: has files, and
 * nothing it lacks is wanted.
 */
export type ItemStatus = "available" | "downloading" | "wanted" | "missing";

export interface ItemStanding {
  readonly status: ItemStatus;
  readonly missing: number;
}

/** A movie or album (episodeId null), or an episode. */
export interface MissingTarget {
  readonly itemId: number;
  readonly episodeId: number | null;
}

export interface GrabTarget extends MissingTarget {
  /** Ladder index of the current file, null when missing. */
  readonly upgradeFrom: number | null;
  /** Standing of its audio languages; null when missing or unknown. */
  readonly languageFrom: number | null;
}

/** Whether a release is worth replacing what the target has. */
export function improves(
  { qualityIndex, audio }: Pick<RankedRelease, "qualityIndex" | "audio">,
  { upgradeFrom, languageFrom }: GrabTarget,
  { cutoff }: QualityProfile,
): boolean {
  if (upgradeFrom === null) {
    return true;
  }
  // A language that is only possible is no reason: the file could turn out the same.
  const proven = audio?.proven ?? Number.POSITIVE_INFINITY;
  if (languageFrom !== null && proven < languageFrom) {
    return true;
  }
  return (
    (languageFrom === null || proven === languageFrom) &&
    upgradeFrom > cutoff &&
    (qualityIndex ?? upgradeFrom) < upgradeFrom
  );
}

/** Where one episode or album stands against what is on disk. */
export type ReleaseState = "have" | "downloading" | "missing" | "upcoming";

export interface ReleaseStates {
  /** By episode id; an episode that cannot be judged is absent. */
  readonly episodes: ReadonlyMap<number, ReleaseState>;
  /** By item id, for items wanted as a whole. */
  readonly items: ReadonlyMap<number, ReleaseState>;
  /** Ids of the episodes that are monitored, with their season and series. */
  readonly watched: ReadonlySet<number>;
}

export interface SeriesFiles {
  /** File ids by episode id; a file that holds several episodes is under each. */
  readonly episodes: ReadonlyMap<number, readonly number[]>;
  /** A file that names no known episode, which keeps the series from being judged. */
  readonly unplaced: { readonly id: number; readonly relativePath: string } | null;
}

export interface Wanted {
  /**
   * What may be grabbed for one item: what is missing, and files below the cutoff
   * or not in the first audio language of the profile.
   */
  readonly targets: (itemId: number) => readonly GrabTarget[];
  /** Everything wanted that has no file, of one library or of all. */
  readonly missing: (module?: LibraryModule) => readonly MissingTarget[];
  readonly statuses: (itemIds: readonly number[]) => ReadonlyMap<number, ItemStatus>;
  /** The status of each item with the number of episodes, or whole items, it is missing. */
  readonly standings: (itemIds: readonly number[]) => ReadonlyMap<number, ItemStanding>;
  /** State of every episode and whole item, monitored or not, as of the given day. */
  readonly releaseStates: (itemIds: readonly number[], today: string) => ReleaseStates;
  /** Which files each episode of a series has. */
  readonly seriesFiles: (itemId: number) => SeriesFiles;
}

const IN_FLIGHT_STATUSES = new Set(["grabbed", "downloading", "paused", "completed"]);

type Episode = Pick<
  EpisodeRow,
  | "id"
  | "seasonId"
  | "episodeNumber"
  | "airDate"
  | "monitored"
  | "tvdbSeasonNumber"
  | "tvdbEpisodeNumber"
>;

export interface Series {
  readonly episodes: readonly Episode[];
  /** Season row id to season number. */
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly monitoredSeasons: ReadonlySet<number>;
}

interface LibraryFile extends Pick<
  MediaFileRow,
  "id" | "relativePath" | "quality" | "language" | "sourceDownloadId"
> {
  readonly episodeIds: readonly number[];
}

type InFlight = Pick<DownloadRow, "episodeId" | "releaseTitle">;

/** An item with everything the rule looks at. */
interface LoadedItem {
  readonly id: number;
  readonly module: LibraryModule;
  readonly monitor: boolean;
  readonly originalLanguage: string | null;
  /** The day an album comes out, or the year or month when no more is known. */
  readonly releaseDate: string;
  readonly series: Series | null;
  readonly files: readonly LibraryFile[];
  readonly inFlight: readonly InFlight[];
}

/** Whether the item is of the type its library holds. */
function belongsToLibrary({ module, type }: ItemRow): boolean {
  return isLibraryModule(module) && libraryFor(module).itemType === type;
}

/** Whether the item is wanted episode by episode. */
export function isByEpisode(item: ItemRow): boolean {
  return (
    belongsToLibrary(item) &&
    isLibraryModule(item.module) &&
    libraryFor(item.module).wantedAs === "episodes"
  );
}

/** Episodes a number names, read as library and as TVDB numbering. */
function episodesNamed(series: Series, season: number, number: number): readonly Episode[] {
  return series.episodes.filter(
    (episode) =>
      (series.seasonNumbers.get(episode.seasonId) === season && episode.episodeNumber === number) ||
      (episode.tvdbSeasonNumber === season && episode.tvdbEpisodeNumber === number),
  );
}

/** Episodes an unlinked file covers; null when it cannot be placed. */
function unlinkedEpisodes(file: LibraryFile, series: Series): readonly number[] | null {
  const named = namedEpisodes(path.basename(file.relativePath));
  // S00E00 is no episode: the file could be any of them.
  if (named?.season === 0 && named.episodes.includes(0)) {
    return null;
  }
  // Specials that match nothing are ignored.
  if (named?.season === 0 && named.episodes.length === 0) {
    return [];
  }
  if (named === null || named.episodes.length === 0) {
    return null;
  }
  const covered: number[] = [];
  for (const number of named.episodes) {
    const matches = episodesNamed(series, named.season, number);
    if (matches.length === 0 && named.season !== 0) {
      return null;
    }
    covered.push(...matches.map((episode) => episode.id));
  }
  return covered;
}

/** Further episodes named by a linked file that holds more than one. */
function extraEpisodes(file: LibraryFile, series: Series): readonly number[] {
  const named = namedEpisodes(path.basename(file.relativePath));
  if (named === null || named.episodes.length < 2) {
    return [];
  }
  return named.episodes.flatMap((number) =>
    episodesNamed(series, named.season, number).map((episode) => episode.id),
  );
}

export function loadSeries(library: LibraryRepository, itemId: number): Series {
  const seasons = library.findSeasonsBySeries(itemId);
  return {
    episodes: library.findEpisodesBySeries(itemId),
    seasonNumbers: new Map(seasons.map((season) => [season.id, season.seasonNumber])),
    monitoredSeasons: new Set(
      seasons.filter((season) => season.monitored).map((season) => season.id),
    ),
  };
}

/** Episodes these downloads cover; null when the whole series is. */
function coveredEpisodes(rows: readonly InFlight[], series: Series): ReadonlySet<number> | null {
  const { episodes, seasonNumbers } = series;
  const covered = new Set<number>();
  for (const row of rows) {
    const named = namedEpisodes(row.releaseTitle);
    if (row.episodeId !== null) {
      covered.add(row.episodeId);
    } else if (named === null) {
      return null;
    } else if (named.episodes.length === 0) {
      for (const episode of episodes) {
        if (
          seasonNumbers.get(episode.seasonId) === named.season ||
          episode.tvdbSeasonNumber === named.season
        ) {
          covered.add(episode.id);
        }
      }
    }
    for (const releaseEpisode of named?.episodes ?? []) {
      const episode = translateEpisode({
        episodes,
        seasonNumbers,
        releaseSeason: named?.season ?? 0,
        releaseEpisode,
      });
      if (episode !== null) {
        covered.add(episode.id);
      }
    }
  }
  return covered;
}

/** Whether another download in flight is for the same movie or episodes. */
export function hasOtherDownloadInFlight(
  context: { readonly library: LibraryRepository; readonly downloads: DownloadRepository },
  download: DownloadRow,
): boolean {
  const { library, downloads } = context;
  const { itemId } = download;
  if (itemId === null) {
    return false;
  }
  const others = downloads
    .listDownloadsByItem(itemId)
    .filter((row) => row.id !== download.id && IN_FLIGHT_STATUSES.has(row.status));
  if (others.length === 0) {
    return false;
  }
  const item = library.findItemById(itemId);
  if (item === null || !isByEpisode(item)) {
    return true;
  }
  const series = loadSeries(library, itemId);
  const own = coveredEpisodes([download], series);
  const theirs = coveredEpisodes(others, series);
  return own === null || theirs === null || [...own].some((episodeId) => theirs.has(episodeId));
}

/** The files of a series by episode; the file that cannot be placed when there is one. */
function placeFiles(
  files: readonly LibraryFile[],
  series: Series,
):
  | {
      readonly linked: ReadonlyMap<number, readonly LibraryFile[]>;
      /** Episodes whose files must be kept. */
      readonly kept: ReadonlySet<number>;
    }
  | { readonly unplaced: LibraryFile } {
  const linked = new Map<number, LibraryFile[]>();
  const kept = new Set<number>();
  for (const file of files) {
    const links = file.episodeIds;
    const others =
      links.length === 0 ? unlinkedEpisodes(file, series) : extraEpisodes(file, series);
    if (others === null) {
      return { unplaced: file };
    }
    const covered = new Set([...links, ...others]);
    // An unlinked or multi-episode file counts as present and is never upgraded.
    const keep = links.length === 0 || covered.size > 1;
    for (const episodeId of covered) {
      linked.set(episodeId, [...(linked.get(episodeId) ?? []), file]);
      if (keep) {
        kept.add(episodeId);
      }
    }
  }
  return { linked, kept };
}

/** The files each episode has; only linked episodes count while a file cannot be placed. */
function heldFiles(
  files: readonly LibraryFile[],
  series: Series,
): {
  readonly byEpisode: ReadonlyMap<number, readonly LibraryFile[]>;
  readonly unplaced: LibraryFile | null;
} {
  const placed = placeFiles(files, series);
  if (!("unplaced" in placed)) {
    return { byEpisode: placed.linked, unplaced: null };
  }
  const byEpisode = new Map<number, LibraryFile[]>();
  for (const file of files) {
    for (const episodeId of file.episodeIds) {
      byEpisode.set(episodeId, [...(byEpisode.get(episodeId) ?? []), file]);
    }
  }
  return { byEpisode, unplaced: placed.unplaced };
}

/** Where an item stands. An episode id is null for an item wanted as a whole. */
interface Standing {
  readonly missing: readonly (number | null)[];
  /** Whether a file the item lacks is in flight. */
  readonly arriving: boolean;
  /** Files a better release may replace. */
  readonly replaceable: ReadonlyMap<number | null, readonly LibraryFile[]>;
  /** The file that keeps a series from being judged. */
  readonly unplaced: LibraryFile | null;
}

const NOTHING: Standing = {
  missing: [],
  arriving: false,
  replaceable: new Map(),
  unplaced: null,
};

function standingOfWhole(item: LoadedItem, today: string): Standing {
  const { files, inFlight, monitor, releaseDate } = item;
  if (inFlight.length > 0) {
    return { ...NOTHING, arriving: files.length === 0 };
  }
  if (!monitor || releaseDate > today.slice(0, releaseDate.length)) {
    return NOTHING;
  }
  return files.length === 0
    ? { ...NOTHING, missing: [null] }
    : { ...NOTHING, replaceable: new Map([[null, files]]) };
}

/** Whether the series, the season and the episode are all monitored. */
function isWatched(item: LoadedItem, series: Series, episode: Episode): boolean {
  return item.monitor && episode.monitored && series.monitoredSeasons.has(episode.seasonId);
}

function standingOfSeries(item: LoadedItem, series: Series, today: string): Standing {
  const { files, inFlight } = item;
  const isAired = ({ airDate }: Episode): boolean =>
    airDate !== null && airDate !== "" && airDate <= today;

  const placed = placeFiles(files, series);
  if ("unplaced" in placed) {
    return { ...NOTHING, unplaced: placed.unplaced };
  }
  const { linked, kept } = placed;
  const busy = coveredEpisodes(inFlight, series);
  const missing: number[] = [];
  const replaceable = new Map<number | null, readonly LibraryFile[]>();
  let arriving = files.length === 0 && inFlight.length > 0;
  for (const episode of series.episodes) {
    const current = linked.get(episode.id);
    const aired = isAired(episode);
    if (busy === null || busy.has(episode.id)) {
      arriving ||= current === undefined && (busy !== null || aired);
    } else if (aired && isWatched(item, series, episode)) {
      if (current === undefined) {
        missing.push(episode.id);
      } else if (!kept.has(episode.id)) {
        replaceable.set(episode.id, current);
      }
    }
  }
  return { missing, arriving, replaceable, unplaced: null };
}

function wholeState(item: LoadedItem, today: string): ReleaseState {
  const { files, inFlight, releaseDate } = item;
  if (files.length > 0) {
    return "have";
  }
  if (inFlight.length > 0) {
    return "downloading";
  }
  return releaseDate > today.slice(0, releaseDate.length) ? "upcoming" : "missing";
}

function episodeStates(
  item: LoadedItem,
  series: Series,
  today: string,
): readonly (readonly [number, ReleaseState])[] {
  const { byEpisode, unplaced } = heldFiles(item.files, series);
  const busy = coveredEpisodes(item.inFlight, series);
  return series.episodes.flatMap(({ id, airDate }): (readonly [number, ReleaseState])[] => {
    const aired = airDate !== null && airDate !== "" && airDate <= today;
    if (byEpisode.has(id)) {
      return [[id, "have"]];
    }
    if (busy === null ? aired : busy.has(id)) {
      return [[id, "downloading"]];
    }
    if (!aired) {
      return [[id, "upcoming"]];
    }
    // A file that names no known episode could be this one.
    return unplaced === null ? [[id, "missing"]] : [];
  });
}

function statusOf(item: LoadedItem, standing: Standing): ItemStatus {
  if (standing.missing.length > 0) {
    return "wanted";
  }
  if (standing.arriving) {
    return "downloading";
  }
  return item.files.length > 0 ? "available" : "missing";
}

function groupBy<Row, Value>(
  rows: readonly Row[],
  key: (row: Row) => number,
  value: (row: Row) => Value,
): ReadonlyMap<number, readonly Value[]> {
  const groups = new Map<number, Value[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) {
      groups.set(key(row), [value(row)]);
    } else {
      group.push(value(row));
    }
  }
  return groups;
}

const LISTED = "(SELECT value FROM json_each(?))";

/** Loads items in a fixed number of queries, however many there are. */
function loadItems(db: Database, itemIds: readonly number[]): readonly LoadedItem[] {
  const ids = JSON.stringify(itemIds);
  const items = db
    .query<
      {
        id: number;
        module: string;
        type: string;
        monitor: number;
        originalLanguage: string | null;
        releaseDate: string | null;
      },
      [string]
    >(
      `SELECT i.id, i.module, i.type, i.monitor, i.original_language AS originalLanguage,
              a.release_date AS releaseDate
       FROM items i LEFT JOIN albums a ON a.item_id = i.id
       WHERE i.id IN ${LISTED} ORDER BY i.id`,
    )
    .all(ids);
  const links = groupBy(
    db
      .query<{ fileId: number; episodeId: number }, [string]>(
        `SELECT ef.media_file_id AS fileId, ef.episode_id AS episodeId
         FROM media_files mf JOIN episode_files ef ON ef.media_file_id = mf.id
         WHERE mf.item_id IN ${LISTED} ORDER BY ef.episode_id`,
      )
      .all(ids),
    (row) => row.fileId,
    (row) => row.episodeId,
  );
  const files = groupBy(
    db
      .query<
        {
          id: number;
          itemId: number;
          relativePath: string;
          quality: string | null;
          language: string | null;
          sourceDownloadId: number | null;
        },
        [string]
      >(
        `SELECT id, item_id AS itemId, relative_path AS relativePath, quality, language,
                source_download_id AS sourceDownloadId
         FROM media_files WHERE item_id IN ${LISTED} ORDER BY path`,
      )
      .all(ids),
    (row) => row.itemId,
    (row): LibraryFile => ({ ...row, episodeIds: links.get(row.id) ?? [] }),
  );
  const inFlight = groupBy(
    db
      .query<
        { itemId: number; episodeId: number | null; releaseTitle: string; status: string },
        [string]
      >(
        `SELECT item_id AS itemId, episode_id AS episodeId, release_title AS releaseTitle, status
         FROM downloads WHERE item_id IN ${LISTED}`,
      )
      .all(ids)
      .filter((row) => IN_FLIGHT_STATUSES.has(row.status)),
    (row) => row.itemId,
    (row): InFlight => row,
  );
  const seasons = groupBy(
    db
      .query<{ id: number; seriesId: number; number: number; monitored: number }, [string]>(
        `SELECT id, series_id AS seriesId, season_number AS number, monitored
         FROM seasons WHERE series_id IN ${LISTED}`,
      )
      .all(ids),
    (row) => row.seriesId,
    (row) => row,
  );
  const episodes = groupBy(
    db
      .query<Omit<Episode, "monitored"> & { seriesId: number; monitored: number }, [string]>(
        `SELECT e.id, e.series_id AS seriesId, e.season_id AS seasonId,
                e.episode_number AS episodeNumber, e.air_date AS airDate, e.monitored,
                e.tvdb_season_number AS tvdbSeasonNumber, e.tvdb_episode_number AS tvdbEpisodeNumber
         FROM episodes e JOIN seasons s ON s.id = e.season_id
         WHERE e.series_id IN ${LISTED}
         ORDER BY e.series_id, s.season_number, e.episode_number`,
      )
      .all(ids),
    (row) => row.seriesId,
    (row): Episode => ({ ...row, monitored: row.monitored !== 0 }),
  );

  return items.flatMap(({ id, module, type, monitor, originalLanguage, releaseDate }) => {
    if (!isLibraryModule(module) || libraryFor(module).itemType !== type) {
      return [];
    }
    const ofSeries = seasons.get(id) ?? [];
    return [
      {
        id,
        module,
        monitor: monitor !== 0,
        originalLanguage,
        releaseDate: releaseDate ?? "",
        series:
          libraryFor(module).wantedAs === "episodes"
            ? {
                episodes: episodes.get(id) ?? [],
                seasonNumbers: new Map(ofSeries.map((season) => [season.id, season.number])),
                monitoredSeasons: new Set(
                  ofSeries.filter((season) => season.monitored !== 0).map((season) => season.id),
                ),
              }
            : null,
        files: files.get(id) ?? [],
        inFlight: inFlight.get(id) ?? [],
      },
    ];
  });
}

/**
 * The one rule for what is wanted, for pages, bulk actions and the grab
 * decision. Calculated when asked, from files, downloads and air dates.
 */
export function createWanted(options: {
  readonly db: Database;
  /** Says which time zone today is the day of. */
  readonly settings: SettingsService;
  readonly now?: () => Date;
  readonly logger?: Logger;
}): Wanted {
  const { db, settings, logger } = options;
  const now = options.now ?? ((): Date => new Date());
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const reportedSeries = new Set<number>();

  function standing(item: LoadedItem, today: string): Standing {
    const result =
      item.series === null
        ? standingOfWhole(item, today)
        : standingOfSeries(item, item.series, today);
    if (result.unplaced !== null && !reportedSeries.has(item.id)) {
      reportedSeries.add(item.id);
      logger?.info("series not wanted: a file names no known episode", {
        item: item.id,
        file: result.unplaced.relativePath,
      });
    }
    return result;
  }

  function standings(itemIds: readonly number[]): ReadonlyMap<number, ItemStanding> {
    const today = todayFor(settings, now());
    return new Map(
      loadItems(db, itemIds).map((item) => {
        const current = standing(item, today);
        return [item.id, { status: statusOf(item, current), missing: current.missing.length }];
      }),
    );
  }

  /**
   * Ladder index of a file: the better of its own quality and the one in its source
   * download's title; -1 when neither is known or either is outside the ladder.
   */
  function ladderIndex(file: LibraryFile, profile: QualityProfile): number {
    const { mediaType } = profile;
    const own =
      file.quality === null
        ? qualityOf(parseReleaseFor(mediaType, path.basename(file.relativePath)))
        : parseQualityFor(mediaType, file.quality);
    // The quality of an audio file is measured, so its title cannot know better.
    if (libraryFor(mediaType).media === "audio" && own !== null) {
      return findQuality(profile, own);
    }
    const source =
      file.sourceDownloadId === null ? null : downloads.findDownload(file.sourceDownloadId);
    const released =
      source === null ? null : qualityOf(parseReleaseFor(mediaType, source.releaseTitle));
    const indexes = [own, released].flatMap((quality) =>
      quality === null ? [] : [findQuality(profile, quality)],
    );
    return indexes.length === 0 || indexes.includes(-1) ? -1 : Math.min(...indexes);
  }

  /** The target that replaces these files, or null when they must be kept. */
  function upgradeOf(
    { id: itemId, originalLanguage }: LoadedItem,
    [episodeId, files]: readonly [number | null, readonly LibraryFile[]],
    profile: QualityProfile,
  ): GrabTarget | null {
    const indexes = files.map((file) => ladderIndex(file, profile));
    if (indexes.includes(-1)) {
      return null;
    }
    const upgradeFrom = Math.min(...indexes);
    const languageFrom = filesStanding(
      { languages: profile.languages, original: originalLanguage },
      files.map(({ language, relativePath, sourceDownloadId }) => ({
        language,
        name: path.basename(relativePath),
        releaseTitle:
          sourceDownloadId === null
            ? null
            : (downloads.findDownload(sourceDownloadId)?.releaseTitle ?? null),
      })),
    );
    return upgradeFrom > profile.cutoff || (languageFrom ?? 0) > 0
      ? { itemId, episodeId, upgradeFrom, languageFrom }
      : null;
  }

  return {
    seriesFiles(itemId): SeriesFiles {
      const [item] = loadItems(db, [itemId]);
      if (item === undefined || item.series === null) {
        return { episodes: new Map(), unplaced: null };
      }
      const { byEpisode, unplaced } = heldFiles(item.files, item.series);
      return {
        episodes: new Map(
          [...byEpisode].map(([episodeId, files]) => [episodeId, files.map((file) => file.id)]),
        ),
        unplaced:
          unplaced === null ? null : { id: unplaced.id, relativePath: unplaced.relativePath },
      };
    },

    targets(itemId): readonly GrabTarget[] {
      const [item] = loadItems(db, [itemId]);
      if (item === undefined || !item.monitor) {
        return [];
      }
      const { missing, replaceable } = standing(item, todayFor(settings, now()));
      const profile = releases.findItemQualityProfile(itemId) ?? defaultProfileFor(item.module);
      const upgrades = [...replaceable].flatMap((files) => {
        const upgrade = upgradeOf(item, files, profile);
        return upgrade === null ? [] : [upgrade];
      });
      return [
        ...missing.map((episodeId) => ({
          itemId,
          episodeId,
          upgradeFrom: null,
          languageFrom: null,
        })),
        ...upgrades,
      ];
    },

    missing(module): readonly MissingTarget[] {
      const ids = db
        .query<{ id: number }, [string]>(
          `SELECT id FROM items WHERE monitor = 1 AND module IN ${LISTED}`,
        )
        .all(JSON.stringify(module === undefined ? LIBRARY_MODULES : [module]))
        .map((row) => row.id);
      const today = todayFor(settings, now());
      return loadItems(db, ids).flatMap((item) =>
        standing(item, today).missing.map((episodeId) => ({ itemId: item.id, episodeId })),
      );
    },

    releaseStates(itemIds, today): ReleaseStates {
      const loaded = loadItems(db, itemIds);
      return {
        watched: new Set(
          loaded.flatMap((item) => {
            const { series } = item;
            return series === null
              ? []
              : series.episodes
                  .filter((episode) => isWatched(item, series, episode))
                  .map((episode) => episode.id);
          }),
        ),
        episodes: new Map(
          loaded.flatMap((item) =>
            item.series === null ? [] : episodeStates(item, item.series, today),
          ),
        ),
        items: new Map(
          loaded.flatMap((item) =>
            item.series === null ? [[item.id, wholeState(item, today)] as const] : [],
          ),
        ),
      };
    },

    statuses(itemIds): ReadonlyMap<number, ItemStatus> {
      return new Map([...standings(itemIds)].map(([id, { status }]) => [id, status]));
    },

    standings,
  };
}
