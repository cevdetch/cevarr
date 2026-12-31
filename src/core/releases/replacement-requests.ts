import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";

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
  };
}

/** Splits worse placements into those still blocked and those allowed only because of an open replacement request (Rule 17). */
export function splitReplacedWorse<P extends { readonly episodeIds: readonly number[] }, V>(
  db: Database,
  target: { readonly item: { readonly id: number }; readonly download: { readonly versionId: number | null } },
  worse: ReadonlyMap<P, V>,
): { readonly remaining: Map<P, V>; readonly overridden: Map<P, V> } {
  const open = createReplacementRequestsRepository(db)
    .listForItem(target.item.id)
    .filter((row) => row.versionId === target.download.versionId);
  if (open.length === 0) {
    return { remaining: new Map(worse), overridden: new Map() };
  }
  const covered = (placement: P): boolean =>
    placement.episodeIds.length === 0
      ? open.some((row) => row.episodeId === null)
      : placement.episodeIds.every((epId) => open.some((row) => row.episodeId === epId));
  const remaining = new Map<P, V>();
  const overridden = new Map<P, V>();
  for (const [placement, loss] of worse) {
    if (covered(placement)) {
      overridden.set(placement, loss);
    } else {
      remaining.set(placement, loss);
    }
  }
  return { remaining, overridden };
}

export interface ResolvedReplacements {
  readonly count: number;
  readonly itemLevel: boolean;
  readonly episodeIds: ReadonlySet<number>;
}

/** Resolves open replacement requests covered by all files of a finished import. */
export function resolveReplacementsForFiles(
  db: Database,
  importResult: { readonly itemId: number; readonly files: readonly { readonly episodeIds: readonly number[] }[] },
  versionId: number | null,
): ResolvedReplacements {
  if (importResult.files.length === 0) {
    return { count: 0, itemLevel: false, episodeIds: new Set() };
  }
  const episodeIds = [...new Set(importResult.files.flatMap((file) => file.episodeIds))];
  if (episodeIds.length === 0) {
    const deleted = db
      .query<{ id: number }, [number, number | null]>(
        `DELETE FROM replacement_requests
         WHERE item_id = ? AND episode_id IS NULL AND version_id IS ?
         RETURNING id`,
      )
      .all(importResult.itemId, versionId);
    return { count: deleted.length, itemLevel: deleted.length > 0, episodeIds: new Set() };
  }
  const placeholders = episodeIds.map(() => "?").join(", ");
  const deleted = db
    .query<{ episode_id: number | null }, (number | null)[]>(
      `DELETE FROM replacement_requests
       WHERE item_id = ? AND episode_id IN (${placeholders}) AND version_id IS ?
       RETURNING episode_id`,
    )
    .all(importResult.itemId, ...episodeIds, versionId);
  return {
    count: deleted.length,
    itemLevel: false,
    episodeIds: new Set(deleted.map((row) => row.episode_id).filter((id): id is number => id !== null)),
  };
}

/** Collects source download IDs of superseded files that satisfied a resolved replacement request (Rule 10/19). */
export function replacedDownloadIdsForSwap(
  resolved: ResolvedReplacements,
  superseded: readonly { readonly id: number; readonly sourceDownloadId: number | null }[],
  supersededEpisodes: ReadonlyMap<number, readonly number[]>,
): readonly number[] {
  if (resolved.count === 0) {
    return [];
  }
  return [
    ...new Set(
      superseded
        .filter(
          (file) =>
            resolved.itemLevel || (supersededEpisodes.get(file.id) ?? []).some((epId) => resolved.episodeIds.has(epId)),
        )
        .flatMap((file) => file.sourceDownloadId ?? []),
    ),
  ];
}

/**
 * Deletes any replaced source torrents that no longer hold any kept library file
 * after an import resolved an open replacement request (Rule 10/11/19).
 */
export async function finishReplacementSwap(
  db: Database,
  swap: {
    readonly itemId: number;
    readonly resolvedReplacements: ResolvedReplacements;
    readonly replacedDownloadIds: readonly number[];
  },
  deps: {
    readonly removeDownloads?: ((downloadIds: readonly number[], deleteFiles: boolean) => Promise<unknown>) | undefined;
    readonly logger?: Logger | undefined;
  },
): Promise<void> {
  if (
    swap.resolvedReplacements.count === 0 ||
    swap.replacedDownloadIds.length === 0 ||
    deps.removeDownloads === undefined
  ) {
    return;
  }
  const orphaned = [...new Set(swap.replacedDownloadIds)].filter(
    (downloadId) =>
      db
        .query<{ id: number }, [number]>("SELECT id FROM media_files WHERE source_download_id = ? LIMIT 1")
        .get(downloadId) === null,
  );
  if (orphaned.length === 0) {
    return;
  }
  try {
    await deps.removeDownloads(orphaned, true);
  } catch (error) {
    deps.logger?.warn("could not remove replaced torrent after swap import", {
      itemId: swap.itemId,
      downloadIds: orphaned,
      error,
    });
  }
}
