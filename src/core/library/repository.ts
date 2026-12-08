import type { Database } from "bun:sqlite";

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
}

export interface RootFolderRow {
  readonly id: number;
  readonly module: string;
  readonly path: string;
  readonly createdAt: string;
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
}

export interface AddSeriesInput extends CreateItemInput {
  readonly seasons: readonly SeriesSeasonInput[];
}

export interface LibraryRepository {
  readonly findItemByProvider: (provider: string, providerId: string) => ItemRow | null;
  readonly findItemById: (itemId: number) => ItemRow | null;
  readonly upsertItem: (input: CreateItemInput) => ItemRow;
  readonly updateItemMonitor: (itemId: number, monitor: boolean) => void;
  readonly updateItemRootFolder: (itemId: number, rootFolderId: number | null) => void;
  readonly upsertMovie: (itemId: number, movie: MovieRow) => void;
  readonly upsertSeries: (
    itemId: number,
    series: SeriesRow & { readonly seasons: readonly SeriesSeasonInput[] },
  ) => void;
  readonly findRootFolders: (module: string) => readonly RootFolderRow[];
  readonly addRootFolder: (module: string, path: string) => RootFolderRow;
  readonly deleteRootFolder: (id: number) => void;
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
      return row ?? null;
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

    updateItemRootFolder(itemId: number, rootFolderId: number | null): void {
      db.prepare("UPDATE items SET root_folder_id = ?, updated_at = ? WHERE id = ?").run(
        rootFolderId ?? null,
        new Date().toISOString(),
        itemId,
      );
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
        `INSERT INTO series (item_id, network, first_air_date, status)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           network = excluded.network,
           first_air_date = excluded.first_air_date,
           status = excluded.status`,
      ).run(itemId, series.network, series.firstAirDate ?? null, series.status);

      for (const season of series.seasons) {
        db.prepare(
          `INSERT INTO seasons (series_id, season_number, title, overview, poster_path, monitored)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(series_id, season_number) DO UPDATE SET
             title = excluded.title,
             overview = excluded.overview,
             poster_path = excluded.poster_path,
             monitored = excluded.monitored`,
        ).run(
          itemId,
          season.seasonNumber,
          season.title,
          season.overview,
          season.posterPath,
          season.monitored ? 1 : 0,
        );
        const seasonRow = db
          .query<{ id: number }, [number, number]>(
            "SELECT id FROM seasons WHERE series_id = ? AND season_number = ?",
          )
          .get(itemId, season.seasonNumber);
        if (seasonRow === undefined || seasonRow === null) {
          throw new Error(
            `Failed to insert season ${season.seasonNumber} for series item ${itemId}`,
          );
        }
        for (const episode of season.episodes) {
          db.prepare(
            `INSERT INTO episodes (series_id, season_id, episode_number, absolute_number, title, air_date, overview, still_path, monitored)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            itemId,
            seasonRow.id,
            episode.episodeNumber,
            episode.absoluteNumber ?? null,
            episode.title,
            episode.airDate ?? null,
            episode.overview,
            episode.stillPath,
            episode.monitored ? 1 : 0,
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
  };
}
