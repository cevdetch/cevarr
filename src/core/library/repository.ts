import type { Database } from "bun:sqlite";
import { downloadScopes } from "../releases/wanted";
import type { DownloadScope } from "../releases/wanted";
import { isLibraryItemType, libraryFor } from "../libraries";
import type { LibraryItemType, LibraryModule } from "../libraries";
import type { ItemTitle } from "../metadata/types";

export interface ItemRow {
  readonly id: number;
  readonly module: string;
  readonly type: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly year: number | null;
  readonly overview: string;
  readonly posterPath: string;
  readonly provider: string;
  readonly providerId: string;
  readonly monitor: boolean;
  readonly rootFolderId: number | null;
  readonly folderPath: string;
  /** ISO 639-1; null when unknown, and for albums. */
  readonly originalLanguage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MovieRow {
  readonly itemId: number;
  readonly runtime: number | null;
  readonly releaseDate: string | null;
  readonly studio: string;
  readonly certification: string;
}

export interface SeriesRow {
  readonly itemId: number;
  readonly network: string;
  readonly firstAirDate: string | null;
  readonly status: string;
  /** TheTVDB series id, when resolved (see the tvdb numbering overlay). */
  readonly tvdbId?: number | null;
}

export interface SeasonRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string;
  readonly monitored: boolean;
}

export interface EpisodeRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonId: number;
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly title: string;
  readonly airDate: string | null;
  /** In minutes, null when unknown. */
  readonly runtime: number | null;
  readonly overview: string;
  readonly stillPath: string;
  readonly monitored: boolean;
  /** TVDB (aired-order) coordinates; null when no TVDB mapping exists. */
  readonly tvdbSeasonNumber: number | null;
  readonly tvdbEpisodeNumber: number | null;
  readonly tvdbEpisodeId: number | null;
}

export interface RootFolderRow {
  readonly id: number;
  readonly module: string;
  readonly path: string;
  readonly createdAt: string;
}

export interface ReleasedMovie {
  readonly itemId: number;
  readonly title: string;
  readonly releaseDate: string;
}

export interface UpcomingEpisode {
  /** The library of the series. */
  readonly module: string;
  readonly seasonId: number;
  readonly id: number;
  readonly itemId: number;
  readonly seriesId: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly title: string;
  readonly seriesTitle: string;
  readonly airDate: string | null;
  readonly posterPath: string;
  readonly monitored: boolean;
}

export interface ItemSummary {
  readonly id: number;
  readonly module: string;
  readonly type: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly year: number | null;
  readonly overview: string;
  readonly posterPath: string;
  readonly provider: string;
  readonly providerId: string;
  readonly monitor: boolean;
  readonly rootFolderId: number | null;
  readonly folderPath: string;
  readonly originalLanguage: string | null;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FindItemsOptions {
  module: string;
  type?: string;
  /** Only these items. */
  ids?: readonly number[];
  monitor?: boolean;
  query?: string | null;
  limit: number;
  offset: number;
}

export interface FindItemsResult {
  readonly items: readonly ItemSummary[];
  readonly total: number;
}

export interface CreateItemInput {
  readonly module: string;
  readonly type: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly year: number | null;
  readonly overview: string;
  readonly posterPath: string;
  readonly provider: string;
  readonly providerId: string;
  readonly monitor: boolean;
  readonly rootFolderId: number | null;
  readonly folderPath: string;
  /** Kept as it is when absent or null. */
  readonly originalLanguage?: string | null;
  /** Replaces the known titles; they are kept when absent. */
  readonly titles?: readonly ItemTitle[];
}

export interface SeriesSeasonInput {
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string;
  readonly monitored: boolean;
  readonly episodes: readonly SeriesEpisodeInput[];
}

export interface SeriesEpisodeInput {
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly title: string;
  readonly airDate: string | null;
  /** In minutes; a known one is kept when absent or null. */
  readonly runtime?: number | null;
  readonly overview: string;
  readonly stillPath: string;
  readonly monitored: boolean;
  readonly tvdbSeasonNumber?: number | null;
  readonly tvdbEpisodeNumber?: number | null;
  readonly tvdbEpisodeId?: number | null;
}

export interface EpisodePlace {
  readonly itemId: number;
  readonly seasonId: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
}

/** What a download of a library item is for. */
export interface DownloadSubjectItem {
  readonly itemId: number;
  readonly module: string;
  readonly title: string;
  readonly year: number | null;
  /** The artist of an album; null for everything else. */
  readonly artist: string | null;
  readonly scope: DownloadScope;
}

export interface LibraryRepository {
  readonly findItemByProvider: (provider: string, providerId: string, type: LibraryItemType) => ItemRow | null;
  readonly findItemById: (itemId: number) => ItemRow | null;
  readonly upsertItem: (input: CreateItemInput) => ItemRow;
  /** What these items are called in every known language. */
  readonly findTitles: (itemIds: readonly number[]) => ReadonlyMap<number, readonly ItemTitle[]>;
  readonly updateItemMonitor: (itemId: number, monitor: boolean) => void;
  readonly updateItemRootFolder: (itemId: number, rootFolderId: number | null) => void;
  readonly upsertMovie: (itemId: number, movie: MovieRow) => void;
  /** Minutes of a movie, null when unknown. */
  readonly findMovieRuntime: (itemId: number) => number | null;
  readonly upsertSeries: (
    itemId: number,
    series: SeriesRow & { readonly seasons: readonly SeriesSeasonInput[] },
  ) => void;
  readonly findItems: (options: FindItemsOptions) => FindItemsResult;
  /** Records that something changed for the item, which moves it up the recent ones. */
  readonly touchItem: (itemId: number) => void;
  readonly findRootFolders: (module: string) => readonly RootFolderRow[];
  readonly addRootFolder: (module: string, path: string) => RootFolderRow;
  readonly deleteRootFolder: (id: number) => void;
  readonly findSeasonsBySeries: (seriesId: number) => readonly SeasonRow[];
  readonly findEpisodesBySeries: (seriesId: number) => readonly EpisodeRow[];
  /** The season an episode of the series is in, or null when the series has no such episode. */
  readonly findSeasonOfEpisode: (seriesId: number, episodeId: number) => number | null;
  /** Series and numbers of these episodes, keyed by episode id, in one query. */
  readonly findEpisodePlaces: (episodeIds: readonly number[]) => ReadonlyMap<number, EpisodePlace>;
  readonly findUpcomingEpisodes: (options: {
    readonly from: string;
    readonly to: string;
    readonly monitored?: boolean;
  }) => readonly UpcomingEpisode[];
  /** The item and the part of it each download is for, by download id. */
  readonly findDownloadSubjects: (
    rows: Parameters<typeof downloadScopes>[1],
  ) => ReadonlyMap<number, DownloadSubjectItem>;
  /** Movies whose full release date lies between two days. */
  readonly moviesReleased: (options: {
    readonly from: string;
    readonly to: string;
    readonly monitored?: boolean;
  }) => readonly ReleasedMovie[];
  readonly updateSeasonMonitor: (seasonId: number, monitored: boolean) => void;
  readonly updateEpisodeMonitor: (episodeId: number, monitored: boolean) => void;
}

/** Every monitored movie or series of a module. */
export function findMonitoredItems(library: LibraryRepository, module: LibraryModule): readonly ItemRow[] {
  const items: ItemRow[] = [];
  for (;;) {
    const page = library.findItems({
      module,
      type: libraryFor(module).itemType,
      monitor: true,
      limit: 1000,
      offset: items.length,
    });
    items.push(...page.items);
    if (page.items.length < 1000) {
      return items;
    }
  }
}

function itemTypeOf(type: string): LibraryItemType {
  if (!isLibraryItemType(type)) {
    throw new Error(`Unknown library item type: ${type}`);
  }
  return type;
}

export function createLibraryRepository(db: Database): LibraryRepository {
  function replaceTitles(itemId: number, titles: readonly ItemTitle[] | undefined): void {
    if (titles === undefined) {
      return;
    }
    db.transaction(() => {
      db.prepare("DELETE FROM item_titles WHERE item_id = ?").run(itemId);
      const insert = db.prepare("INSERT OR IGNORE INTO item_titles (item_id, language, title) VALUES (?, ?, ?)");
      for (const { language, title } of titles) {
        insert.run(itemId, language, title);
      }
    })();
  }

  return {
    findItemByProvider(provider: string, providerId: string, type: LibraryItemType): ItemRow | null {
      const row = db
        .query<ItemRow, [string, string, LibraryItemType]>(
          `SELECT id, module, type, title, sort_title AS sortTitle, year, overview,
                  poster_path AS posterPath, provider, provider_id AS providerId,
                  monitor AS monitor, root_folder_id AS rootFolderId, folder_path AS folderPath,
                  original_language AS originalLanguage, created_at AS createdAt, updated_at AS updatedAt
           FROM items WHERE provider = ? AND provider_id = ? AND type = ?`,
        )
        .get(provider, providerId, type);
      if (row === null || row === undefined) {
        return null;
      }
      return { ...row, monitor: Number(row.monitor) !== 0 };
    },

    findItemById(itemId: number): ItemRow | null {
      const row = db
        .query<ItemRow, [number]>(
          `SELECT id, module, type, title, sort_title AS sortTitle, year, overview,
                  poster_path AS posterPath, provider, provider_id AS providerId,
                  monitor AS monitor, root_folder_id AS rootFolderId, folder_path AS folderPath,
                  original_language AS originalLanguage, created_at AS createdAt, updated_at AS updatedAt
           FROM items WHERE id = ?`,
        )
        .get(itemId);
      if (row === null || row === undefined) {
        return null;
      }
      return { ...row, monitor: Number(row.monitor) !== 0 };
    },

    upsertItem(input: CreateItemInput): ItemRow {
      const existing = this.findItemByProvider(input.provider, input.providerId, itemTypeOf(input.type));
      const now = new Date().toISOString();
      if (existing !== null) {
        db.prepare(
          `UPDATE items SET title = ?, sort_title = ?, year = ?, overview = ?,
                  poster_path = ?, monitor = ?, root_folder_id = ?, folder_path = ?,
                  original_language = COALESCE(?, original_language), updated_at = ?
           WHERE id = ?`,
        ).run(
          input.title,
          input.sortTitle,
          input.year,
          input.overview,
          input.posterPath,
          input.monitor ? 1 : 0,
          input.rootFolderId ?? null,
          input.folderPath,
          input.originalLanguage ?? null,
          now,
          existing.id,
        );
        replaceTitles(existing.id, input.titles);
        return this.findItemById(existing.id)!;
      }
      const result = db
        .prepare(
          `INSERT INTO items (module, type, title, sort_title, year, overview, poster_path,
                    provider, provider_id, monitor, root_folder_id, folder_path,
                    original_language, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.module,
          input.type,
          input.title,
          input.sortTitle,
          input.year,
          input.overview,
          input.posterPath,
          input.provider,
          input.providerId,
          input.monitor ? 1 : 0,
          input.rootFolderId ?? null,
          input.folderPath,
          input.originalLanguage ?? null,
          now,
          now,
        );
      const itemId = Number(result.lastInsertRowid);
      replaceTitles(itemId, input.titles);
      return this.findItemById(itemId)!;
    },

    findTitles(itemIds: readonly number[]): ReadonlyMap<number, readonly ItemTitle[]> {
      const rows = db
        .query<ItemTitle & { itemId: number }, [string]>(
          `SELECT item_id AS itemId, language, title FROM item_titles
           WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
        )
        .all(JSON.stringify(itemIds));
      return Map.groupBy(rows, (row) => row.itemId);
    },

    updateItemMonitor(itemId: number, monitor: boolean): void {
      db.prepare("UPDATE items SET monitor = ?, updated_at = ? WHERE id = ?").run(
        monitor ? 1 : 0,
        new Date().toISOString(),
        itemId,
      );
    },

    updateItemRootFolder(itemId: number, rootFolderId: number | null): void {
      db.prepare("UPDATE items SET root_folder_id = ?, updated_at = ? WHERE id = ?").run(
        rootFolderId ?? null,
        new Date().toISOString(),
        itemId,
      );
    },

    touchItem(itemId: number): void {
      db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), itemId);
    },

    upsertMovie(itemId: number, movie: MovieRow): void {
      db.prepare(
        `INSERT INTO movies (item_id, runtime, release_date, studio, certification)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           runtime = excluded.runtime,
           release_date = excluded.release_date,
           studio = excluded.studio,
           certification = excluded.certification`,
      ).run(itemId, movie.runtime ?? null, movie.releaseDate ?? null, movie.studio, movie.certification);
    },

    findMovieRuntime(itemId: number): number | null {
      const row = db
        .query<{ runtime: number | null }, [number]>("SELECT runtime FROM movies WHERE item_id = ?")
        .get(itemId);
      return row?.runtime ?? null;
    },

    upsertSeries(itemId: number, series: SeriesRow & { readonly seasons: readonly SeriesSeasonInput[] }): void {
      db.prepare(
        `INSERT INTO series (item_id, network, first_air_date, status, tvdb_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           network = excluded.network,
           first_air_date = excluded.first_air_date,
           status = excluded.status,
           tvdb_id = COALESCE(excluded.tvdb_id, series.tvdb_id)`,
      ).run(itemId, series.network, series.firstAirDate ?? null, series.status, series.tvdbId ?? null);

      // Monitoring belongs to the admin: an update never changes it, and new
      // episodes of an unmonitored season start unmonitored.
      for (const season of series.seasons) {
        db.prepare(
          `INSERT INTO seasons (series_id, season_number, title, overview, poster_path, monitored)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(series_id, season_number) DO UPDATE SET
             title = excluded.title,
             overview = excluded.overview,
             poster_path = excluded.poster_path`,
        ).run(itemId, season.seasonNumber, season.title, season.overview, season.posterPath, season.monitored ? 1 : 0);
        const seasonRow = db
          .query<{ id: number; monitored: number }, [number, number]>(
            "SELECT id, monitored FROM seasons WHERE series_id = ? AND season_number = ?",
          )
          .get(itemId, season.seasonNumber);
        if (seasonRow === undefined || seasonRow === null) {
          throw new Error(`Failed to insert season ${season.seasonNumber} for series item ${itemId}`);
        }
        for (const episode of season.episodes) {
          db.prepare(
            `INSERT INTO episodes (series_id, season_id, episode_number, absolute_number, title, air_date, runtime, overview, still_path, monitored, tvdb_season_number, tvdb_episode_number, tvdb_episode_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(season_id, episode_number) DO UPDATE SET
               absolute_number = excluded.absolute_number,
               title = excluded.title,
               air_date = excluded.air_date,
               runtime = COALESCE(excluded.runtime, runtime),
               overview = excluded.overview,
               still_path = excluded.still_path,
               tvdb_season_number = COALESCE(excluded.tvdb_season_number, tvdb_season_number),
               tvdb_episode_number = COALESCE(excluded.tvdb_episode_number, tvdb_episode_number),
               tvdb_episode_id = COALESCE(excluded.tvdb_episode_id, tvdb_episode_id)`,
          ).run(
            itemId,
            seasonRow.id,
            episode.episodeNumber,
            episode.absoluteNumber ?? null,
            episode.title,
            episode.airDate ?? null,
            episode.runtime ?? null,
            episode.overview,
            episode.stillPath,
            episode.monitored && (seasonRow.monitored !== 0 || !season.monitored) ? 1 : 0,
            episode.tvdbSeasonNumber ?? null,
            episode.tvdbEpisodeNumber ?? null,
            episode.tvdbEpisodeId ?? null,
          );
        }
      }
    },

    findRootFolders(module: string): readonly RootFolderRow[] {
      return db
        .query<RootFolderRow, [string]>(
          `SELECT id, module, path, created_at AS createdAt FROM root_folders WHERE module = ? ORDER BY path`,
        )
        .all(module);
    },

    addRootFolder(module: string, path: string): RootFolderRow {
      const result = db
        .prepare("INSERT INTO root_folders (module, path, created_at) VALUES (?, ?, ?)")
        .run(module, path, new Date().toISOString());
      const id = result.lastInsertRowid as number;
      const row = db
        .query<RootFolderRow, [number]>(
          "SELECT id, module, path, created_at AS createdAt FROM root_folders WHERE id = ?",
        )
        .get(id);
      if (row === undefined || row === null) {
        throw new Error(`Failed to insert root folder for module ${module} at ${path}`);
      }
      return row;
    },

    deleteRootFolder(id: number): void {
      db.prepare("DELETE FROM root_folders WHERE id = ?").run(id);
    },

    findItems(options: FindItemsOptions): FindItemsResult {
      const { module, type, ids, monitor, query, limit, offset } = options;

      const conditions: string[] = ["i.module = ?"];
      const values: (string | number | boolean)[] = [module];

      if (type !== undefined && type !== null) {
        conditions.push("i.type = ?");
        values.push(type);
      }
      if (ids !== undefined) {
        conditions.push("i.id IN (SELECT value FROM json_each(?))");
        values.push(JSON.stringify(ids));
      }
      if (monitor !== undefined && monitor !== null) {
        conditions.push("i.monitor = ?");
        values.push(monitor ? 1 : 0);
      }
      if (query !== undefined && query !== null && query.trim() !== "") {
        conditions.push("(i.title LIKE ? OR i.sort_title LIKE ?)");
        const like = `%${query.trim()}%`;
        values.push(like, like);
      }

      const where = conditions.join(" AND ");

      const countRow = db
        .prepare<{ total: number }, typeof values>(`SELECT COUNT(*) AS total FROM items i WHERE ${where}`)
        .get(...values);
      const total = countRow === null || countRow === undefined ? 0 : countRow.total;

      const rows: ItemSummary[] = db
        .query<ItemSummary, typeof values>(
          `SELECT i.id, i.module, i.type, i.title, i.sort_title AS sortTitle, i.year,
                  i.overview, i.poster_path AS posterPath, i.provider, i.provider_id AS providerId,
                  i.monitor AS monitor, i.root_folder_id AS rootFolderId, i.folder_path AS folderPath,
                  i.original_language AS originalLanguage,
                  i.created_at AS createdAt, i.updated_at AS updatedAt,
                  mf.quality AS quality, mf.id AS mediaFileId
           FROM (
             SELECT * FROM items i WHERE ${where}
             ORDER BY i.title COLLATE NOCASE, i.id
             LIMIT ? OFFSET ?
           ) i
           LEFT JOIN media_files mf ON mf.id = (
             SELECT id FROM media_files WHERE item_id = i.id
             ORDER BY version_id IS NOT NULL, imported_at DESC, id LIMIT 1
           )
           ORDER BY i.title COLLATE NOCASE, i.id`,
        )
        .all(...values, limit, offset);

      return {
        items: rows.map((row): ItemSummary => ({
          id: row.id,
          module: row.module,
          type: row.type,
          title: row.title,
          sortTitle: row.sortTitle,
          year: row.year,
          overview: row.overview,
          posterPath: row.posterPath,
          provider: row.provider,
          providerId: row.providerId,
          monitor: Number(row.monitor) !== 0,
          rootFolderId: row.rootFolderId,
          folderPath: row.folderPath,
          originalLanguage: row.originalLanguage,
          quality: row.quality ?? null,
          mediaFileId: row.mediaFileId ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
        total,
      };
    },

    findSeasonsBySeries(seriesId: number): readonly SeasonRow[] {
      const rows: SeasonRow[] = db
        .query<SeasonRow, [number]>(
          `SELECT id, series_id AS seriesId, season_number AS seasonNumber, title, overview,
                  poster_path AS posterPath, monitored AS monitored
           FROM seasons WHERE series_id = ? ORDER BY season_number`,
        )
        .all(seriesId);
      return rows.map((row): SeasonRow => ({
        id: row.id,
        seriesId: row.seriesId,
        seasonNumber: row.seasonNumber,
        title: row.title,
        overview: row.overview,
        posterPath: row.posterPath,
        monitored: Number(row.monitored) !== 0,
      }));
    },

    findDownloadSubjects(rows: Parameters<typeof downloadScopes>[1]): ReadonlyMap<number, DownloadSubjectItem> {
      const itemIds = JSON.stringify(rows.map(({ itemId }) => itemId));
      const found = db
        .query<Omit<DownloadSubjectItem, "scope">, [string]>(
          `SELECT i.id AS itemId, i.module, i.title, i.year, a.artist_credit AS artist
           FROM items i LEFT JOIN albums a ON a.item_id = i.id
           WHERE i.id IN (SELECT value FROM json_each(?))`,
        )
        .all(itemIds);
      const items = new Map(found.map((item) => [item.itemId, item]));
      const scopes = downloadScopes(db, rows);
      const subjects = new Map<number, DownloadSubjectItem>();
      for (const { id, itemId } of rows) {
        const item = itemId === null ? undefined : items.get(itemId);
        const scope = scopes.get(id);
        if (item !== undefined && scope !== undefined) {
          subjects.set(id, {
            itemId: item.itemId,
            module: item.module,
            title: item.title,
            year: item.year,
            artist: item.artist,
            scope,
          });
        }
      }
      return subjects;
    },

    findEpisodePlaces(episodeIds: readonly number[]): ReadonlyMap<number, EpisodePlace> {
      const rows = db
        .query<EpisodePlace & { id: number }, [string]>(
          `SELECT e.id, e.series_id AS itemId, e.season_id AS seasonId,
                  s.season_number AS seasonNumber, e.episode_number AS episodeNumber
           FROM episodes e
           JOIN seasons s ON s.id = e.season_id
           WHERE e.id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(episodeIds));
      return new Map(rows.map(({ id, ...place }) => [id, place]));
    },
    findSeasonOfEpisode(seriesId: number, episodeId: number): number | null {
      const row = db
        .query<{ seasonId: number }, [number, number]>(
          "SELECT season_id AS seasonId FROM episodes WHERE id = ? AND series_id = ?",
        )
        .get(episodeId, seriesId);
      return row?.seasonId ?? null;
    },

    findEpisodesBySeries(seriesId: number): readonly EpisodeRow[] {
      const rows: EpisodeRow[] = db
        .query<EpisodeRow, [number]>(
          `SELECT e.id, e.series_id AS seriesId, e.season_id AS seasonId,
                  e.episode_number AS episodeNumber, e.absolute_number AS absoluteNumber,
                  e.title, e.air_date AS airDate, e.runtime, e.overview, e.still_path AS stillPath,
                  e.monitored AS monitored,
                  e.tvdb_season_number AS tvdbSeasonNumber,
                  e.tvdb_episode_number AS tvdbEpisodeNumber,
                  e.tvdb_episode_id AS tvdbEpisodeId
           FROM episodes e WHERE e.series_id = ? ORDER BY e.season_id, e.episode_number`,
        )
        .all(seriesId);
      return rows.map((row): EpisodeRow => ({
        id: row.id,
        seriesId: row.seriesId,
        seasonId: row.seasonId,
        episodeNumber: row.episodeNumber,
        absoluteNumber: row.absoluteNumber,
        title: row.title,
        airDate: row.airDate,
        runtime: row.runtime,
        overview: row.overview,
        stillPath: row.stillPath,
        monitored: Number(row.monitored) !== 0,
        tvdbSeasonNumber: row.tvdbSeasonNumber ?? null,
        tvdbEpisodeNumber: row.tvdbEpisodeNumber ?? null,
        tvdbEpisodeId: row.tvdbEpisodeId ?? null,
      }));
    },

    updateSeasonMonitor(seasonId: number, monitored: boolean): void {
      db.prepare("UPDATE seasons SET monitored = ? WHERE id = ?").run(monitored ? 1 : 0, seasonId);
    },

    updateEpisodeMonitor(episodeId: number, monitored: boolean): void {
      db.prepare("UPDATE episodes SET monitored = ? WHERE id = ?").run(monitored ? 1 : 0, episodeId);
    },

    moviesReleased({ from, to, monitored }): readonly ReleasedMovie[] {
      return db
        .query<ReleasedMovie, [string, string, number]>(
          `SELECT i.id AS itemId, i.title, m.release_date AS releaseDate
           FROM movies m JOIN items i ON i.id = m.item_id
           WHERE length(m.release_date) = 10 AND m.release_date BETWEEN ? AND ? AND i.monitor >= ?
           ORDER BY m.release_date, i.title`,
        )
        .all(from, to, monitored === true ? 1 : 0);
    },

    findUpcomingEpisodes(options: {
      readonly from: string;
      readonly to: string;
      readonly monitored?: boolean;
    }): readonly UpcomingEpisode[] {
      const conditions: string[] = ["e.air_date IS NOT NULL AND e.air_date >= ? AND e.air_date <= ?"];
      const values: (string | number | boolean)[] = [options.from, options.to];

      if (options.monitored === true) {
        conditions.push("e.monitored = ?");
        values.push(1);
      }

      const where = conditions.join(" AND ");
      const rows = db
        .query<
          {
            id: number;
            module: string;
            season_id: number;
            item_id: number;
            series_id: number;
            season_number: number;
            episode_number: number;
            title: string;
            series_title: string;
            air_date: string | null;
            poster_path: string;
            monitored: number;
          },
          typeof values
        >(
          `SELECT e.id, it.module, e.season_id, e.series_id, i.item_id AS item_id,
                  s.season_number AS season_number, e.episode_number AS episode_number,
                  e.title, it.title AS series_title, e.air_date,
                  s.poster_path AS poster_path, e.monitored
           FROM episodes e
           JOIN seasons s ON s.id = e.season_id
           JOIN series i ON i.item_id = s.series_id
           JOIN items it ON it.id = i.item_id
           WHERE ${where}
           ORDER BY e.air_date, s.season_number, e.episode_number`,
        )
        .all(...values);

      return rows.map((row) => ({
        id: row.id,
        module: row.module,
        itemId: row.item_id,
        seriesId: row.series_id,
        seasonId: row.season_id,
        seasonNumber: row.season_number,
        episodeNumber: row.episode_number,
        title: row.title,
        seriesTitle: row.series_title,
        airDate: row.air_date,
        posterPath: row.poster_path,
        monitored: row.monitored !== 0,
      }));
    },
  };
}
