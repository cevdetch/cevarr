import type { Database } from "bun:sqlite";
import type { MediaFileRow } from "./types";

interface MediaFileDbRow {
  readonly id: number;
  readonly item_id: number;
  readonly path: string;
  readonly relative_path: string;
  readonly size: number;
  readonly quality: string | null;
  readonly codec: string | null;
  readonly hdr: string | null;
  readonly language: string | null;
  readonly release_group: string | null;
  readonly source_download_id: number | null;
  readonly imported_at: string;
}

function mapMediaFileRow(row: MediaFileDbRow): MediaFileRow {
  return {
    id: row.id,
    itemId: row.item_id,
    path: row.path,
    relativePath: row.relative_path,
    size: row.size,
    quality: row.quality,
    codec: row.codec,
    hdr: row.hdr,
    language: row.language,
    releaseGroup: row.release_group,
    sourceDownloadId: row.source_download_id,
    importedAt: row.imported_at,
  };
}

export interface MediaFilesRepository {
  readonly createMediaFile: (input: {
    readonly itemId: number;
    readonly path: string;
    readonly relativePath: string;
    readonly size: number;
    readonly quality: string | null;
    readonly codec: string | null;
    readonly hdr: string | null;
    readonly language: string | null;
    readonly releaseGroup: string | null;
    readonly sourceDownloadId: number | null;
  }) => MediaFileRow;
  readonly linkEpisode: (input: {
    readonly mediaFileId: number;
    readonly episodeId: number;
  }) => void;
  readonly findMediaFilesByItem: (itemId: number) => readonly MediaFileRow[];
  readonly findMediaFilesByDownload: (downloadId: number) => readonly MediaFileRow[];
  readonly findMediaFileByPath: (path: string) => MediaFileRow | null;
  readonly findEpisodeIds: (mediaFileId: number) => readonly number[];
  /** Removes the row together with its episode links; the file is untouched. */
  readonly deleteMediaFile: (id: number) => boolean;
}

export function createMediaFilesRepository(db: Database): MediaFilesRepository {
  return {
    createMediaFile(input): MediaFileRow {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO media_files (item_id, path, relative_path, size, quality, codec, hdr, language, release_group, source_download_id, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.itemId,
          input.path,
          input.relativePath,
          input.size,
          input.quality ?? null,
          input.codec ?? null,
          input.hdr ?? null,
          input.language ?? null,
          input.releaseGroup ?? null,
          input.sourceDownloadId ?? null,
          now,
        );
      const id = Number(result.lastInsertRowid);
      const row = db
        .prepare<MediaFileDbRow, [number]>("SELECT * FROM media_files WHERE id = ?")
        .get(id);
      if (row === null || row === undefined) {
        throw new Error(`Failed to insert media file for item ${input.itemId}`);
      }
      return mapMediaFileRow(row);
    },

    linkEpisode(input): void {
      db.prepare(`INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)`).run(
        input.mediaFileId,
        input.episodeId,
      );
    },

    findMediaFilesByItem(itemId: number): readonly MediaFileRow[] {
      const rows: MediaFileDbRow[] = db
        .prepare<MediaFileDbRow, [number]>(
          "SELECT * FROM media_files WHERE item_id = ? ORDER BY path",
        )
        .all(itemId);
      return rows.map((row) => mapMediaFileRow(row));
    },

    findMediaFilesByDownload(downloadId: number): readonly MediaFileRow[] {
      const rows: MediaFileDbRow[] = db
        .prepare<MediaFileDbRow, [number]>(
          "SELECT * FROM media_files WHERE source_download_id = ? ORDER BY path",
        )
        .all(downloadId);
      return rows.map((row) => mapMediaFileRow(row));
    },

    findMediaFileByPath(path: string): MediaFileRow | null {
      const row: MediaFileDbRow | null = db
        .prepare<MediaFileDbRow, [string]>("SELECT * FROM media_files WHERE path = ? LIMIT 1")
        .get(path);
      if (row === null || row === undefined) {
        return null;
      }
      return mapMediaFileRow(row);
    },

    findEpisodeIds(mediaFileId: number): readonly number[] {
      return db
        .prepare<{ episode_id: number }, [number]>(
          "SELECT episode_id FROM episode_files WHERE media_file_id = ? ORDER BY episode_id",
        )
        .all(mediaFileId)
        .map((row) => row.episode_id);
    },

    deleteMediaFile(id: number): boolean {
      db.prepare("DELETE FROM episode_files WHERE media_file_id = ?").run(id);
      const result = db.prepare("DELETE FROM media_files WHERE id = ?").run(id);
      return (result.changes ?? 0) > 0;
    },
  };
}
