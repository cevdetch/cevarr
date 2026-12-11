import type { Database } from "bun:sqlite";

export interface SeenRelease {
  readonly id: number;
  readonly indexerId: number;
  readonly guid: string;
  readonly firstSeenAt: string;
}

export interface SeenReleases {
  readonly has: (indexerId: number, guid: string) => boolean;
  readonly firstSeenAt: (indexerId: number, guid: string) => string | null;
  readonly mark: (indexerId: number, guid: string) => void;
  readonly markMany: (indexerId: number, guids: readonly string[]) => void;
  readonly cleanup: (olderThanDays: number) => number;
}

export function createSeenReleases(db: Database): SeenReleases {
  function has(indexerId: number, guid: string): boolean {
    const row = db
      .prepare<{ id: number }, [number, string]>(
        "SELECT id FROM seen_releases WHERE indexer_id = ? AND guid = ? LIMIT 1",
      )
      .get(indexerId, guid);
    return row !== null && row !== undefined;
  }

  function firstSeenAt(indexerId: number, guid: string): string | null {
    const row = db
      .prepare<{ first_seen_at: string }, [number, string]>(
        "SELECT first_seen_at FROM seen_releases WHERE indexer_id = ? AND guid = ? LIMIT 1",
      )
      .get(indexerId, guid);
    return row?.first_seen_at ?? null;
  }

  function mark(indexerId: number, guid: string): void {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO seen_releases (indexer_id, guid, first_seen_at)
       VALUES (?, ?, ?)`,
    ).run(indexerId, guid, now);
  }

  function markMany(indexerId: number, guids: readonly string[]): void {
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO seen_releases (indexer_id, guid, first_seen_at)
       VALUES (?, ?, ?)`,
    );
    for (const guid of guids) {
      insert.run(indexerId, guid, now);
    }
  }

  function cleanup(olderThanDays: number): number {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
    const result = db.prepare("DELETE FROM seen_releases WHERE first_seen_at < ?").run(cutoff);
    return result.changes ?? 0;
  }

  return { has, firstSeenAt, mark, markMany, cleanup };
}
