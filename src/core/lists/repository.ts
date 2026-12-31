import type { Database } from "bun:sqlite";
import { isLibraryModule } from "../libraries";
import { parseListSource } from "./parse";
import type { ImportListRow, SaveImportListInput } from "./types";

interface ImportListDbRow {
  readonly id: number;
  readonly name: string;
  readonly source: string;
  readonly external_id: string;
  readonly module: string;
  readonly root_folder_id: number | null;
  readonly quality_profile_id: number | null;
  readonly monitored: number;
  readonly enabled: number;
  readonly previewed_ids_json: string | null;
  readonly previewed_at: string | null;
  readonly last_synced_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function parsePreviewIds(raw: string | null): readonly string[] | null {
  if (raw === null || raw === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed.filter((value): value is string => typeof value === "string" && value !== "");
  } catch {
    return null;
  }
}

function mapList(row: ImportListDbRow): ImportListRow | null {
  const source = parseListSource(row.source);
  if (source === null || !isLibraryModule(row.module)) {
    return null;
  }
  const previewedIds = row.previewed_at === null ? null : parsePreviewIds(row.previewed_ids_json);
  return {
    id: row.id,
    name: row.name,
    source,
    externalId: row.external_id,
    module: row.module,
    rootFolderId: row.root_folder_id,
    qualityProfileId: row.quality_profile_id,
    monitored: row.monitored === 1,
    enabled: row.enabled === 1,
    previewedIds,
    previewedAt: previewedIds === null ? null : row.previewed_at,
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ImportListRepository {
  readonly listAll: () => readonly ImportListRow[];
  readonly findById: (id: number) => ImportListRow | null;
  readonly create: (input: SaveImportListInput) => ImportListRow;
  readonly update: (id: number, input: SaveImportListInput) => ImportListRow | null;
  readonly savePreview: (id: number, ids: readonly string[], at?: string) => void;
  readonly markSynced: (id: number, at?: string) => void;
  readonly recordAddition: (entry: {
    readonly listId: number | null;
    readonly providerId: string;
    readonly isFirstRun: boolean;
    readonly at?: string;
  }) => void;
  readonly countDailyAdditionsSince: (isoStart: string) => number;
  readonly remove: (id: number) => boolean;
}

function findListById(db: Database, id: number): ImportListRow | null {
  const row = db.query<ImportListDbRow, [number]>("SELECT * FROM import_lists WHERE id = ? LIMIT 1").get(id);
  return row === null ? null : mapList(row);
}

function insertList(db: Database, input: SaveImportListInput): ImportListRow {
  const now = new Date().toISOString();
  const result = db
    .query(
      `INSERT INTO import_lists
         (name, source, external_id, module, root_folder_id, quality_profile_id, monitored, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.source,
      input.externalId,
      input.module,
      input.rootFolderId,
      input.qualityProfileId,
      input.monitored ? 1 : 0,
      input.enabled ? 1 : 0,
      now,
      now,
    );
  const saved = findListById(db, Number(result.lastInsertRowid));
  if (saved === null) {
    throw new Error("List could not be saved.");
  }
  return saved;
}

function updateList(db: Database, id: number, input: SaveImportListInput): ImportListRow | null {
  const existing = findListById(db, id);
  if (existing === null) {
    return null;
  }
  const sameTarget =
    existing.source === input.source && existing.externalId === input.externalId && existing.module === input.module;
  const now = new Date().toISOString();
  db.query(
    `UPDATE import_lists SET
       name = ?,
       source = ?,
       external_id = ?,
       module = ?,
       root_folder_id = ?,
       quality_profile_id = ?,
       monitored = ?,
       enabled = ?,
       previewed_ids_json = ?,
       previewed_at = ?,
       last_synced_at = ?,
       updated_at = ?
     WHERE id = ?`,
  ).run(
    input.name,
    input.source,
    input.externalId,
    input.module,
    input.rootFolderId,
    input.qualityProfileId,
    input.monitored ? 1 : 0,
    input.enabled ? 1 : 0,
    sameTarget && existing.previewedIds !== null ? JSON.stringify(existing.previewedIds) : null,
    sameTarget ? existing.previewedAt : null,
    sameTarget ? existing.lastSyncedAt : null,
    now,
    id,
  );
  return findListById(db, id);
}

export function createImportListRepository(db: Database): ImportListRepository {
  return {
    listAll: () =>
      db
        .query<ImportListDbRow, []>("SELECT * FROM import_lists ORDER BY name, id")
        .all()
        .map((row) => mapList(row))
        .filter((row): row is ImportListRow => row !== null),
    findById: (id) => findListById(db, id),
    create: (input) => insertList(db, input),
    update: (id, input) => updateList(db, id, input),
    savePreview(id, ids, at = new Date().toISOString()): void {
      db.query("UPDATE import_lists SET previewed_ids_json = ?, previewed_at = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(ids),
        at,
        at,
        id,
      );
    },
    markSynced(id, at = new Date().toISOString()): void {
      db.query("UPDATE import_lists SET last_synced_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
    },
    recordAddition(entry): void {
      db.query("INSERT INTO list_additions (list_id, provider_id, is_first_run, added_at) VALUES (?, ?, ?, ?)").run(
        entry.listId,
        entry.providerId,
        entry.isFirstRun ? 1 : 0,
        entry.at ?? new Date().toISOString(),
      );
    },
    countDailyAdditionsSince(isoStart): number {
      const row = db
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM list_additions WHERE is_first_run = 0 AND added_at >= ?",
        )
        .get(isoStart);
      return row?.count ?? 0;
    },
    remove: (id) => db.query("DELETE FROM import_lists WHERE id = ?").run(id).changes > 0,
  };
}
