import type { Database } from "bun:sqlite";

export interface KeptUnusedDownload {
  readonly key: string;
  readonly kind: "client" | "leftover";
  readonly name: string;
  readonly path: string;
  readonly clientId: number | null;
  readonly externalId: string | null;
  readonly keptAt: string;
}

interface KeptRow {
  readonly entry_key: string;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly client_id: number | null;
  readonly external_id: string | null;
  readonly kept_at: string;
}

function mapKeptRow(row: KeptRow): KeptUnusedDownload | null {
  if (row.kind !== "client" && row.kind !== "leftover") {
    return null;
  }
  return {
    key: row.entry_key,
    kind: row.kind,
    name: row.name,
    path: row.path,
    clientId: row.client_id,
    externalId: row.external_id,
    keptAt: row.kept_at,
  };
}

/** Deterministic identity key for an entry shown on `/queue/unused`. */
export function unusedEntryKey(entry: {
  readonly kind: "client" | "leftover";
  readonly clientId: number | null;
  readonly externalId: string | null;
  readonly path: string;
}): string {
  return entry.kind === "client"
    ? `client:${String(entry.clientId)}:${(entry.externalId ?? "").toLowerCase()}`
    : `leftover:${entry.path}`;
}

export function isKeptUnusedKey(db: Readonly<Database>, key: string): boolean {
  return (
    db
      .query<{ readonly one: number }, [string]>(
        "SELECT 1 AS one FROM kept_unused_downloads WHERE entry_key = ? LIMIT 1",
      )
      .get(key) !== null
  );
}

export function readKeptUnusedKeys(db: Readonly<Database>): ReadonlySet<string> {
  const rows = db.query<{ readonly entry_key: string }, []>("SELECT entry_key FROM kept_unused_downloads").all();
  return new Set(rows.map(({ entry_key: key }) => key));
}

export function listKeptUnused(db: Readonly<Database>): readonly KeptUnusedDownload[] {
  return db
    .query<KeptRow, []>(
      `SELECT entry_key, kind, name, path, client_id, external_id, kept_at
       FROM kept_unused_downloads
       ORDER BY kept_at DESC, name ASC`,
    )
    .all()
    .flatMap((row) => mapKeptRow(row) ?? []);
}

export function keepUnusedEntry(
  db: Database,
  entry: {
    readonly key: string;
    readonly kind: "client" | "leftover";
    readonly name: string;
    readonly path: string;
    readonly clientId: number | null;
    readonly externalId: string | null;
  },
): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO kept_unused_downloads (entry_key, kind, name, path, client_id, external_id, kept_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(entry.key, entry.kind, entry.name, entry.path, entry.clientId, entry.externalId, new Date().toISOString());
  return result.changes > 0;
}

export function unkeepUnusedEntry(db: Database, key: string): KeptUnusedDownload | null {
  if (key === "") {
    return null;
  }
  return db.transaction((): KeptUnusedDownload | null => {
    const row = db
      .query<KeptRow, [string]>(
        `SELECT entry_key, kind, name, path, client_id, external_id, kept_at
         FROM kept_unused_downloads
         WHERE entry_key = ?`,
      )
      .get(key);
    if (row === null) {
      return null;
    }
    db.prepare("DELETE FROM kept_unused_downloads WHERE entry_key = ?").run(key);
    return mapKeptRow(row);
  })();
}
