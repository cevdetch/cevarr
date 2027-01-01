import type { Database } from "bun:sqlite";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { countedSeries } from "../releases/numbered-episodes";
import { fileEpisodes } from "../releases/wanted";
import type { Series } from "../releases/wanted";
import type { LocalMediaFile } from "./match";

export interface VideoItemRow {
  readonly id: number;
  readonly module: LibraryModule;
  readonly type: string;
  readonly title: string;
  readonly year: number | null;
  readonly providerId: string;
}

export interface SeasonRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonNumber: number;
}

export interface EpisodeRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonId: number;
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly tvdbSeasonNumber: number | null;
  readonly tvdbEpisodeNumber: number | null;
  readonly runtime: number | null;
  readonly airDate: string | null;
  readonly monitored: boolean;
}

export interface StoredMediaFile extends LocalMediaFile {
  readonly relativePath: string;
  readonly episodesByHand: boolean;
}

export interface WatchedLibraryData {
  readonly rootFolders: readonly string[];
  readonly items: readonly VideoItemRow[];
  readonly files: readonly StoredMediaFile[];
  readonly filesById: ReadonlyMap<number, StoredMediaFile>;
  readonly filesByItem: ReadonlyMap<number, readonly StoredMediaFile[]>;
  readonly seasonsBySeries: ReadonlyMap<number, readonly SeasonRow[]>;
  readonly episodesBySeason: ReadonlyMap<number, readonly EpisodeRow[]>;
  readonly fileIdsByEpisode: ReadonlyMap<number, readonly number[]>;
  /** Keyed by `${type}:${providerId}` -> linked requester account keys (null when unlinked). */
  readonly requestersByTitle: ReadonlyMap<string, readonly (string | null)[]>;
}

interface RawItemRow {
  readonly id: number;
  readonly module: string;
  readonly type: string;
  readonly title: string;
  readonly year: number | null;
  readonly provider_id: string;
}

interface RawMediaFileRow {
  readonly id: number;
  readonly item_id: number;
  readonly path: string;
  readonly relative_path: string;
  readonly episodes_by_hand: number;
  readonly size: number;
}

interface RawSeasonRow {
  readonly id: number;
  readonly series_id: number;
  readonly season_number: number;
}

interface RawEpisodeRow {
  readonly id: number;
  readonly series_id: number;
  readonly season_id: number;
  readonly episode_number: number;
  readonly absolute_number: number | null;
  readonly tvdb_season_number: number | null;
  readonly tvdb_episode_number: number | null;
  readonly runtime: number | null;
  readonly air_date: string | null;
  readonly monitored: number;
}

interface RawEpisodeFileRow {
  readonly episode_id: number;
  readonly media_file_id: number;
}

interface RawTitleRow {
  readonly item_id: number;
  readonly title: string;
}

interface RawRequesterRow {
  readonly type: string;
  readonly provider_id: string;
  readonly jellyfin_id: string | null;
}

function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function pushToMap<Key, Value>(map: Map<Key, Value[]>, key: Key, value: Value): void {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
}

function loadAlternateTitles(
  db: Database,
  seriesModules: readonly LibraryModule[],
): ReadonlyMap<number, readonly string[]> {
  const absoluteModules = seriesModules.filter((module) => libraryFor(module).absoluteNumbers);
  const titlesByItem = new Map<number, string[]>();
  if (absoluteModules.length === 0) {
    return titlesByItem;
  }
  const placeholders = sqlPlaceholders(absoluteModules.length);
  const rows = db
    .query<RawTitleRow, string[]>(
      `SELECT it.item_id, it.title
       FROM item_titles it
       JOIN items i ON i.id = it.item_id
       WHERE i.module IN (${placeholders})`,
    )
    .all(...absoluteModules);
  for (const row of rows) {
    pushToMap(titlesByItem, row.item_id, row.title);
  }
  return titlesByItem;
}

function loadExplicitFileLinks(
  db: Database,
  seriesModules: readonly LibraryModule[],
): ReadonlyMap<number, readonly number[]> {
  const placeholders = sqlPlaceholders(seriesModules.length);
  const links = db
    .query<RawEpisodeFileRow, string[]>(
      `SELECT ef.episode_id, ef.media_file_id
       FROM episode_files ef
       JOIN episodes e ON e.id = ef.episode_id
       JOIN items i ON i.id = e.series_id
       WHERE i.module IN (${placeholders})`,
    )
    .all(...seriesModules);
  const episodeIdsByFile = new Map<number, number[]>();
  for (const link of links) {
    pushToMap(episodeIdsByFile, link.media_file_id, link.episode_id);
  }
  return episodeIdsByFile;
}

function mapSeriesEpisodes(
  db: Database,
  seriesModules: readonly LibraryModule[],
): {
  readonly seasonsBySeries: ReadonlyMap<number, readonly SeasonRow[]>;
  readonly episodesBySeries: ReadonlyMap<number, readonly EpisodeRow[]>;
  readonly episodesBySeason: ReadonlyMap<number, readonly EpisodeRow[]>;
} {
  const placeholders = sqlPlaceholders(seriesModules.length);
  const seasonsBySeries = new Map<number, SeasonRow[]>();
  const episodesBySeries = new Map<number, EpisodeRow[]>();
  const episodesBySeason = new Map<number, EpisodeRow[]>();
  const seasons = db
    .query<RawSeasonRow, string[]>(
      `SELECT s.id, s.series_id, s.season_number
       FROM seasons s
       JOIN items i ON i.id = s.series_id
       WHERE i.module IN (${placeholders})
       ORDER BY s.season_number ASC`,
    )
    .all(...seriesModules);
  for (const row of seasons) {
    pushToMap(seasonsBySeries, row.series_id, {
      id: row.id,
      seriesId: row.series_id,
      seasonNumber: row.season_number,
    });
  }
  const episodes = db
    .query<RawEpisodeRow, string[]>(
      `SELECT e.id, e.series_id, e.season_id, e.episode_number, e.absolute_number,
              e.tvdb_season_number, e.tvdb_episode_number, e.runtime, e.air_date, e.monitored
       FROM episodes e
       JOIN items i ON i.id = e.series_id
       WHERE i.module IN (${placeholders})`,
    )
    .all(...seriesModules);
  for (const row of episodes) {
    const episode: EpisodeRow = {
      id: row.id,
      seriesId: row.series_id,
      seasonId: row.season_id,
      episodeNumber: row.episode_number,
      absoluteNumber: row.absolute_number,
      tvdbSeasonNumber: row.tvdb_season_number,
      tvdbEpisodeNumber: row.tvdb_episode_number,
      runtime: row.runtime,
      airDate: row.air_date,
      monitored: row.monitored === 1,
    };
    pushToMap(episodesBySeries, row.series_id, episode);
    pushToMap(episodesBySeason, row.season_id, episode);
  }
  return { seasonsBySeries, episodesBySeries, episodesBySeason };
}

function loadSeriesStructure(
  db: Database,
  seriesModules: readonly LibraryModule[],
  context: {
    readonly items: readonly VideoItemRow[];
    readonly filesByItem: ReadonlyMap<number, readonly StoredMediaFile[]>;
  },
): Pick<WatchedLibraryData, "seasonsBySeries" | "episodesBySeason" | "fileIdsByEpisode"> {
  if (seriesModules.length === 0) {
    return {
      seasonsBySeries: new Map(),
      episodesBySeason: new Map(),
      fileIdsByEpisode: new Map(),
    };
  }
  const { seasonsBySeries, episodesBySeries, episodesBySeason } = mapSeriesEpisodes(db, seriesModules);
  const explicitByFile = loadExplicitFileLinks(db, seriesModules);
  const titlesByItem = loadAlternateTitles(db, seriesModules);
  const fileIdsByEpisode = new Map<number, number[]>();

  for (const item of context.items) {
    if (libraryFor(item.module).wantedAs !== "episodes") {
      continue;
    }
    const files = context.filesByItem.get(item.id) ?? [];
    if (files.length === 0) {
      continue;
    }
    const seasons = seasonsBySeries.get(item.id) ?? [];
    const series: Series = {
      counted: countedSeries(item, titlesByItem.get(item.id) ?? []),
      episodes: episodesBySeries.get(item.id) ?? [],
      seasonNumbers: new Map(seasons.map((season) => [season.id, season.seasonNumber])),
    };
    for (const file of files) {
      const covered = fileEpisodes(
        {
          relativePath: file.relativePath,
          episodeIds: explicitByFile.get(file.id) ?? [],
          episodesByHand: file.episodesByHand,
        },
        series,
      );
      for (const episodeId of covered) {
        pushToMap(fileIdsByEpisode, episodeId, file.id);
      }
    }
  }
  return { seasonsBySeries, episodesBySeason, fileIdsByEpisode };
}

function loadRequesters(db: Database): ReadonlyMap<string, readonly (string | null)[]> {
  const rows = db
    .query<RawRequesterRow, []>(
      `SELECT r.type, r.provider_id, u.jellyfin_id
       FROM requests r
       JOIN users u ON u.id = r.user_id
       WHERE r.refusal IS NULL`,
    )
    .all();
  const requestersByTitle = new Map<string, (string | null)[]>();
  for (const row of rows) {
    const linkedKey = row.jellyfin_id === null || row.jellyfin_id === "" ? null : `jellyfin:${row.jellyfin_id}`;
    pushToMap(requestersByTitle, `${row.type}:${row.provider_id}`, linkedKey);
  }
  return requestersByTitle;
}

/** Loads all video items, files, season/episode links (via shared fileEpisodes), and non-refused requests. */
export function loadWatchedLibraryData(db: Database, videoModules: readonly LibraryModule[]): WatchedLibraryData {
  const placeholders = sqlPlaceholders(videoModules.length);
  const rootFolders = db
    .query<{ path: string }, string[]>(`SELECT path FROM root_folders WHERE module IN (${placeholders})`)
    .all(...videoModules)
    .map(({ path }) => path);

  const items: VideoItemRow[] = db
    .query<RawItemRow, string[]>(
      `SELECT id, module, type, title, year, provider_id FROM items WHERE module IN (${placeholders})`,
    )
    .all(...videoModules)
    .flatMap((row) =>
      isLibraryModule(row.module)
        ? [
            {
              id: row.id,
              module: row.module,
              type: row.type,
              title: row.title,
              year: row.year,
              providerId: row.provider_id,
            },
          ]
        : [],
    );

  const files: StoredMediaFile[] = db
    .query<RawMediaFileRow, string[]>(
      `SELECT mf.id, mf.item_id, mf.path, mf.relative_path, mf.episodes_by_hand, mf.size
       FROM media_files mf
       JOIN items i ON i.id = mf.item_id
       WHERE i.module IN (${placeholders})`,
    )
    .all(...videoModules)
    .map((row) => ({
      id: row.id,
      itemId: row.item_id,
      path: row.path,
      relativePath: row.relative_path,
      episodesByHand: row.episodes_by_hand === 1,
      size: Math.max(0, row.size),
    }));

  const filesById = new Map(files.map((file) => [file.id, file]));
  const filesByItem = new Map<number, StoredMediaFile[]>();
  for (const file of files) {
    pushToMap(filesByItem, file.itemId, file);
  }
  const seriesModules = videoModules.filter((module) => libraryFor(module).wantedAs === "episodes");
  return {
    rootFolders,
    items,
    files,
    filesById,
    filesByItem,
    ...loadSeriesStructure(db, seriesModules, { items, filesByItem }),
    requestersByTitle: loadRequesters(db),
  };
}
