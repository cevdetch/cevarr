import type { Database } from "bun:sqlite";
import { libraryFor, type LibraryModule } from "../libraries";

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
  readonly status: string;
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

export interface UpcomingEpisode {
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
  readonly status: string;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FindItemsOptions {
  module: string;
  type?: string;
  status?: string;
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
  readonly status: string;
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
  readonly overview: string;
  readonly stillPath: string;
  readonly monitored: boolean;
  readonly tvdbSeasonNumber?: number | null;
  readonly tvdbEpisodeNumber?: number | null;
  readonly tvdbEpisodeId?: number | null;
}

export interface AddSeriesInput extends CreateItemInput {
  readonly seasons: readonly SeriesSeasonInput[];
}

export interface LibraryRepository {
  readonly findItemByProvider: (provider: string, providerId: string) => ItemRow | null;
  readonly findItemById: (itemId: number) => ItemRow | null;
  readonly upsertItem: (input: CreateItemInput) => ItemRow;
  readonly updateItemMonitor: (itemId: number, monitor: boolean) => void;
  /**
   * Unmonitor every wanted item (optionally scoped to one module): monitored,
   * no media file, and no download in flight — the derived "wanted" set.
   * Items with a file or an in-flight download stay monitored. Returns the
   * number of items unmonitored.
   */
  readonly unmonitorWanted: (module?: string) => number;
  /** Ids of items that `unmonitorWanted` would flip (monitored, no file, no in-flight download). */
  readonly findWantedItemIds: (module?: string) => readonly number[];
  readonly updateItemRootFolder: (itemId: number, rootFolderId: number | null) => void;
  readonly upsertMovie: (itemId: number, movie: MovieRow) => void;
  readonly upsertSeries: (
    itemId: number,
    series: SeriesRow & { readonly seasons: readonly SeriesSeasonInput[] },
  ) => void;
  readonly findItems: (options: FindItemsOptions) => FindItemsResult;
  readonly deleteItem: (itemId: number) => boolean;
  readonly updateItemStatus: (itemId: number, status: string) => void;
  readonly findRootFolders: (module: string) => readonly RootFolderRow[];
  readonly addRootFolder: (module: string, path: string) => RootFolderRow;
  readonly deleteRootFolder: (id: number) => void;
  readonly findSeasonsBySeries: (seriesId: number) => readonly SeasonRow[];
  readonly findEpisodesBySeries: (seriesId: number) => readonly EpisodeRow[];
  readonly findUpcomingEpisodes: (options: {
    readonly from: string;
    readonly to: string;
    readonly monitored?: boolean;
  }) => readonly UpcomingEpisode[];
  /**
   * Derive an item's status from its media files and in-flight downloads:
   * available when it has a media file, downloading when a download is still
   * in flight (grabbed/downloading/completed but not yet imported), wanted
   * when monitored with neither, missing otherwise.
   */
  readonly deriveItemStatus: (itemId: number, module: string, type: string) => string;
  readonly updateSeasonMonitor: (seasonId: number, monitored: boolean) => void;
  readonly updateEpisodeMonitor: (episodeId: number, monitored: boolean) => void;
}

/** Every monitored movie or series of a module. */
export function findMonitoredItems(
  library: LibraryRepository,
  module: LibraryModule,
): readonly ItemRow[] {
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

export function createLibraryRepository(db: Database): LibraryRepository {
  return {
    findItemByProvider(provider: string, providerId: string): ItemRow | null {
      const row = db
        .query<ItemRow, [string, string]>(
          `SELECT id, module, type, title, sort_title AS sortTitle, year, overview,
                  poster_path AS posterPath, provider, provider_id AS providerId,
                  monitor AS monitor, root_folder_id AS rootFolderId, folder_path AS folderPath,
                  status, created_at AS createdAt, updated_at AS updatedAt
           FROM items WHERE provider = ? AND provider_id = ?`,
        )
        .get(provider, providerId);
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
                  status, created_at AS createdAt, updated_at AS updatedAt
           FROM items WHERE id = ?`,
        )
        .get(itemId);
      if (row === null || row === undefined) {
        return null;
      }
      return { ...row, monitor: Number(row.monitor) !== 0 };
    },

    upsertItem(input: CreateItemInput): ItemRow {
      const existing = this.findItemByProvider(input.provider, input.providerId);
      const now = new Date().toISOString();
      if (existing !== null) {
        db.prepare(
          `UPDATE items SET title = ?, sort_title = ?, year = ?, overview = ?,
                  poster_path = ?, monitor = ?, root_folder_id = ?, folder_path = ?,
                  updated_at = ?, status = ? WHERE id = ?`,
        ).run(
          input.title,
          input.sortTitle,
          input.year,
          input.overview,
          input.posterPath,
          input.monitor ? 1 : 0,
          input.rootFolderId ?? null,
          input.folderPath,
          now,
          input.status,
          existing.id,
        );
        return this.findItemById(existing.id)!;
      }
      const result = db
        .prepare(
          `INSERT INTO items (module, type, title, sort_title, year, overview, poster_path,
                    provider, provider_id, monitor, root_folder_id, folder_path, status,
                    created_at, updated_at)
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
          input.status,
          now,
          now,
        );
      return this.findItemById(result.lastInsertRowid as number)!;
    },

    updateItemMonitor(itemId: number, monitor: boolean): void {
      db.prepare("UPDATE items SET monitor = ?, updated_at = ? WHERE id = ?").run(
        monitor ? 1 : 0,
        new Date().toISOString(),
        itemId,
      );
    },

    findWantedItemIds(module?: string): readonly number[] {
      const conditions = [
        "monitor = 1",
        "NOT EXISTS (SELECT 1 FROM media_files mf WHERE mf.item_id = items.id)",
        `NOT EXISTS (SELECT 1 FROM downloads d WHERE d.item_id = items.id
                     AND d.status IN ('grabbed', 'downloading', 'completed'))`,
      ];
      const values: (string | number)[] = [];
      if (module !== undefined) {
        conditions.push("module = ?");
        values.push(module);
      }
      const rows = db
        .query<{ id: number }, (string | number)[]>(
          `SELECT id FROM items WHERE ${conditions.join(" AND ")} ORDER BY id`,
        )
        .all(...values);
      return rows.map((row) => row.id);
    },

    unmonitorWanted(module?: string): number {
      // Mirror of deriveItemStatus's "wanted": monitored, no media file, and
      // no download still in flight (grabbed/downloading/completed).
      const conditions = [
        "monitor = 1",
        "NOT EXISTS (SELECT 1 FROM media_files mf WHERE mf.item_id = items.id)",
        `NOT EXISTS (SELECT 1 FROM downloads d WHERE d.item_id = items.id
                     AND d.status IN ('grabbed', 'downloading', 'completed'))`,
      ];
      const values: (string | number)[] = [0, new Date().toISOString()];
      if (module !== undefined) {
        conditions.push("module = ?");
        values.push(module);
      }
      const result = db
        .prepare(`UPDATE items SET monitor = ?, updated_at = ? WHERE ${conditions.join(" AND ")}`)
        .run(...values);
      return result.changes ?? 0;
    },

    updateItemRootFolder(itemId: number, rootFolderId: number | null): void {
      db.prepare("UPDATE items SET root_folder_id = ?, updated_at = ? WHERE id = ?").run(
        rootFolderId ?? null,
        new Date().toISOString(),
        itemId,
      );
    },

    updateItemStatus(itemId: number, status: string): void {
      db.prepare("UPDATE items SET status = ?, updated_at = ? WHERE id = ?").run(
        status,
        new Date().toISOString(),
        itemId,
      );
    },

    deriveItemStatus(itemId: number, module: string, type: string): string {
      const item = this.findItemById(itemId);
      if (item === null || item.module !== module || item.type !== type) {
        return "missing";
      }

      const hasMedia = db
        .prepare<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM media_files WHERE item_id = ?")
        .get(itemId);
      if ((hasMedia?.n ?? 0) > 0) {
        return "available";
      }

      // Any download still in flight (grabbed/downloading/completed but not yet
      // imported) means the item is downloading, not wanted.
      const inFlight = db
        .prepare<{ n: number }, [number]>(
          `SELECT COUNT(*) AS n FROM downloads WHERE item_id = ?
           AND status IN ('grabbed', 'downloading', 'completed')`,
        )
        .get(itemId);
      if ((inFlight?.n ?? 0) > 0) {
        return "downloading";
      }

      // Future-dated episodes are not wanted until they air. For TV series,
      // a monitored series with all episodes in the past is "wanted"; one with
      // any future episode still airing is "missing" (not yet wanted).
      if (type === "series") {
        const future = db
          .prepare<{ n: number }, [number, string]>(
            `SELECT COUNT(*) AS n FROM episodes e
             JOIN series s ON s.item_id = e.series_id
             WHERE s.item_id = ?
             AND e.air_date IS NOT NULL AND e.air_date > ?`,
          )
          .get(itemId, new Date().toISOString());
        if ((future?.n ?? 0) > 0) {
          return "missing";
        }
      }

      return item.monitor ? "wanted" : "missing";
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
      ).run(
        itemId,
        movie.runtime ?? null,
        movie.releaseDate ?? null,
        movie.studio,
        movie.certification,
      );
    },

    upsertSeries(
      itemId: number,
      series: SeriesRow & { readonly seasons: readonly SeriesSeasonInput[] },
    ): void {
      db.prepare(
        `INSERT INTO series (item_id, network, first_air_date, status, tvdb_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           network = excluded.network,
           first_air_date = excluded.first_air_date,
           status = excluded.status,
           tvdb_id = COALESCE(excluded.tvdb_id, series.tvdb_id)`,
      ).run(
        itemId,
        series.network,
        series.firstAirDate ?? null,
        series.status,
        series.tvdbId ?? null,
      );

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
        ).run(
          itemId,
          season.seasonNumber,
          season.title,
          season.overview,
          season.posterPath,
          season.monitored ? 1 : 0,
        );
        const seasonRow = db
          .query<{ id: number; monitored: number }, [number, number]>(
            "SELECT id, monitored FROM seasons WHERE series_id = ? AND season_number = ?",
          )
          .get(itemId, season.seasonNumber);
        if (seasonRow === undefined || seasonRow === null) {
          throw new Error(
            `Failed to insert season ${season.seasonNumber} for series item ${itemId}`,
          );
        }
        for (const episode of season.episodes) {
          db.prepare(
            `INSERT INTO episodes (series_id, season_id, episode_number, absolute_number, title, air_date, overview, still_path, monitored, tvdb_season_number, tvdb_episode_number, tvdb_episode_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(season_id, episode_number) DO UPDATE SET
               absolute_number = excluded.absolute_number,
               title = excluded.title,
               air_date = excluded.air_date,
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
      const { module, type, status, monitor, query, limit, offset } = options;

      const conditions: string[] = ["i.module = ?"];
      const values: (string | number | boolean)[] = [module];

      if (type !== undefined && type !== null) {
        conditions.push("i.type = ?");
        values.push(type);
      }
      if (status !== undefined && status !== null && status !== "") {
        conditions.push("i.status = ?");
        values.push(status);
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
        .prepare<{ total: number }, typeof values>(
          `SELECT COUNT(*) AS total FROM items i WHERE ${where}`,
        )
        .get(...values);
      const total = countRow === null || countRow === undefined ? 0 : countRow.total;

      const rows: ItemSummary[] = db
        .query<ItemSummary, typeof values>(
          `SELECT i.id, i.module, i.type, i.title, i.sort_title AS sortTitle, i.year,
                  i.overview, i.poster_path AS posterPath, i.provider, i.provider_id AS providerId,
                  i.monitor AS monitor, i.root_folder_id AS rootFolderId, i.folder_path AS folderPath,
                  i.status, i.created_at AS createdAt, i.updated_at AS updatedAt,
                  mf.quality AS quality, mf.media_file_id AS mediaFileId
           FROM items i
           LEFT JOIN (
             SELECT item_id, id AS media_file_id, quality,
                    ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY imported_at DESC) AS rn
             FROM media_files
           ) mf ON mf.item_id = i.id AND mf.rn = 1
           WHERE ${where}
           ORDER BY i.title COLLATE NOCASE, i.id
           LIMIT ? OFFSET ?`,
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
          status: row.status,
          quality: row.quality ?? null,
          mediaFileId: row.mediaFileId ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
        total,
      };
    },

    deleteItem(itemId: number): boolean {
      // Child rows first: foreign_keys = ON with no ON DELETE CASCADE means
      // deleting items directly violates the FKs from downloads, media_files,
      // seasons/episodes, blocklist, history and scan_results. Deleting the
      // leaves-to-root keeps the FK graph valid inside one transaction.
      const txn = db.transaction(() => {
        db.prepare(
          "DELETE FROM episode_files WHERE episode_id IN (SELECT id FROM episodes WHERE series_id = ?)",
        ).run(itemId);
        db.prepare("DELETE FROM episodes WHERE series_id = ?").run(itemId);
        db.prepare("DELETE FROM seasons WHERE series_id = ?").run(itemId);
        db.prepare(
          "DELETE FROM episode_files WHERE media_file_id IN (SELECT id FROM media_files WHERE item_id = ?)",
        ).run(itemId);
        db.prepare("DELETE FROM media_files WHERE item_id = ?").run(itemId);
        db.prepare("DELETE FROM downloads WHERE item_id = ?").run(itemId);
        db.prepare("DELETE FROM history WHERE item_id = ?").run(itemId);
        db.prepare("DELETE FROM blocklist WHERE item_id = ?").run(itemId);
        db.prepare("UPDATE scan_results SET item_id = NULL WHERE item_id = ?").run(itemId);
        db.prepare("DELETE FROM movies WHERE item_id = ?").run(itemId);
        db.prepare("DELETE FROM series WHERE item_id = ?").run(itemId);
        const result = db.prepare("DELETE FROM items WHERE id = ?").run(itemId);
        return (result.changes ?? 0) > 0;
      });
      return txn();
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

    findEpisodesBySeries(seriesId: number): readonly EpisodeRow[] {
      const rows: EpisodeRow[] = db
        .query<EpisodeRow, [number]>(
          `SELECT e.id, e.series_id AS seriesId, e.season_id AS seasonId,
                  e.episode_number AS episodeNumber, e.absolute_number AS absoluteNumber,
                  e.title, e.air_date AS airDate, e.overview, e.still_path AS stillPath,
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
      db.prepare("UPDATE episodes SET monitored = ? WHERE id = ?").run(
        monitored ? 1 : 0,
        episodeId,
      );
    },

    findUpcomingEpisodes(options: {
      readonly from: string;
      readonly to: string;
      readonly monitored?: boolean;
    }): readonly UpcomingEpisode[] {
      const conditions: string[] = [
        "e.air_date IS NOT NULL AND e.air_date >= ? AND e.air_date <= ?",
      ];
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
          `SELECT e.id, e.season_id, e.series_id, i.item_id AS item_id,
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
        itemId: row.item_id,
        seriesId: row.series_id,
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
