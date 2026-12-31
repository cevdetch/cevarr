import type { Database } from "bun:sqlite";

export interface ReplacementRequestRow {
  readonly id: number;
  readonly itemId: number;
  readonly episodeId: number | null;
  readonly versionId: number | null;
  readonly createdAt: string;
}

export interface ReplacementRequestInput {
  readonly itemId: number;
  readonly episodeId?: number | null;
  readonly versionId?: number | null;
  readonly createdAt?: string;
}

export interface ReplacementRequestsRepository {
  /** Adds an open request unless an identical one already exists; returns null when already open. */
  readonly add: (input: ReplacementRequestInput) => number | null;
  readonly remove: (id: number) => boolean;
  readonly listForItem: (itemId: number) => readonly ReplacementRequestRow[];
  /** Clears open requests covered by a finished import. */
  readonly resolveForImport: (input: {
    readonly itemId: number;
    readonly episodeIds: readonly number[];
    readonly versionId: number | null;
  }) => number;
}

interface RawRow {
  readonly id: number;
  readonly item_id: number;
  readonly episode_id: number | null;
  readonly version_id: number | null;
  readonly created_at: string;
}

function mapRow(row: RawRow): ReplacementRequestRow {
  return {
    id: row.id,
    itemId: row.item_id,
    episodeId: row.episode_id,
    versionId: row.version_id,
    createdAt: row.created_at,
  };
}

export function createReplacementRequestsRepository(db: Database): ReplacementRequestsRepository {
  return {
    add({ itemId, episodeId = null, versionId = null, createdAt }): number | null {
      const existing = db
        .query<{ id: number }, [number, number | null, number | null]>(
          `SELECT id FROM replacement_requests
           WHERE item_id = ? AND episode_id IS ? AND version_id IS ?
           LIMIT 1`,
        )
        .get(itemId, episodeId, versionId);
      if (existing !== null && existing !== undefined) {
        return null;
      }
      const result = db
        .query(
          `INSERT INTO replacement_requests (item_id, episode_id, version_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(itemId, episodeId, versionId, createdAt ?? new Date().toISOString());
      return Number(result.lastInsertRowid);
    },

    remove(id): boolean {
      return (db.query("DELETE FROM replacement_requests WHERE id = ?").run(id).changes ?? 0) > 0;
    },

    listForItem(itemId): readonly ReplacementRequestRow[] {
      return db
        .query<RawRow, [number]>("SELECT * FROM replacement_requests WHERE item_id = ? ORDER BY id")
        .all(itemId)
        .map((row) => mapRow(row));
    },

    resolveForImport({ itemId, episodeIds, versionId }): number {
      if (episodeIds.length === 0) {
        return (
          db
            .query(
              `DELETE FROM replacement_requests
               WHERE item_id = ? AND episode_id IS NULL AND version_id IS ?`,
            )
            .run(itemId, versionId).changes ?? 0
        );
      }
      const placeholders = episodeIds.map(() => "?").join(", ");
      return (
        db
          .query(
            `DELETE FROM replacement_requests
             WHERE item_id = ? AND episode_id IN (${placeholders}) AND version_id IS ?`,
          )
          .run(itemId, ...episodeIds, versionId).changes ?? 0
      );
    },
  };
}

/** Resolves open replacement requests covered by all files of a finished import. */
export function resolveReplacementsForFiles(
  db: Database,
  importResult: { readonly itemId: number; readonly files: readonly { readonly episodeIds: readonly number[] }[] },
  versionId: number | null,
): void {
  if (importResult.files.length === 0) {
    return;
  }
  const episodeIds = [...new Set(importResult.files.flatMap((file) => file.episodeIds))];
  createReplacementRequestsRepository(db).resolveForImport({
    itemId: importResult.itemId,
    episodeIds,
    versionId,
  });
}
