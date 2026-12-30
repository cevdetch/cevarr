import type { Database, SQLQueryBindings } from "bun:sqlite";
import type {
  CreateDownloadClientInput,
  CreateDownloadInput,
  CreateHistoryInput,
  DownloadClientRow,
  DownloadRepository,
  DownloadRow,
  HistoryRow,
  ReasonRow,
  UpdateDownloadClientInput,
} from "./types";

function parseJsonArray(value: string): unknown[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStringMap(value: unknown): { readonly module: string; readonly category: string } {
  if (!isRecord(value)) {
    return { module: "", category: "" };
  }
  return {
    module: typeof value.module === "string" ? value.module : "",
    category: typeof value.category === "string" ? value.category : "",
  };
}

function asRemoteLocalMap(value: unknown): { readonly remote: string; readonly local: string } {
  if (!isRecord(value)) {
    return { remote: "", local: "" };
  }
  return {
    remote: typeof value.remote === "string" ? value.remote : "",
    local: typeof value.local === "string" ? value.local : "",
  };
}

function safeJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore malformed JSON and fall back to an empty object.
  }
  return {};
}

function mapDownloadClientRow(row: DownloadClientDbRow): DownloadClientRow {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    username: row.username,
    password: row.password,
    categoryMap: parseJsonArray(row.category_map).map((item) => asStringMap(item)),
    pathMapping: parseJsonArray(row.path_mapping).map((item) => asRemoteLocalMap(item)),
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
  };
}

interface DownloadClientDbRow {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly base_url: string;
  readonly username: string;
  readonly password: string;
  readonly category_map: string;
  readonly path_mapping: string;
  readonly enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
}

function mapDownloadRow(row: DownloadDbRow): DownloadRow {
  return {
    id: row.id,
    itemId: row.item_id ?? null,
    episodeId: row.episode_id ?? null,
    indexerId: row.indexer_id ?? null,
    downloadClientId: row.download_client_id,
    releaseTitle: row.release_title,
    clientId: row.client_id,
    category: row.category,
    status: row.status,
    size: row.size,
    progress: row.progress,
    error: row.error,
    attempts: row.attempts,
    grabbedAt: row.grabbed_at,
    completedAt: row.completed_at ?? null,
    importedAt: row.imported_at ?? null,
    savePath: row.save_path ?? "",
    replaceBetter: row.replace_better !== 0,
    versionId: row.version_id,
  };
}

interface DownloadDbRow {
  readonly id: number;
  readonly item_id: number | null;
  readonly episode_id: number | null;
  readonly indexer_id: number | null;
  readonly download_client_id: number;
  readonly release_title: string;
  readonly client_id: string;
  readonly category: string;
  readonly status: string;
  readonly size: number;
  readonly progress: number;
  readonly error: string;
  readonly attempts: number;
  readonly grabbed_at: string;
  readonly completed_at: string | null;
  readonly imported_at: string | null;
  readonly save_path: string;
  readonly replace_better: number;
  readonly version_id: number | null;
  readonly updated_at: string;
}

function mapHistoryRow(row: HistoryDbRow): HistoryRow {
  return {
    id: row.id,
    itemId: row.item_id ?? null,
    episodeId: row.episode_id ?? null,
    eventType: row.event_type,
    data: safeJsonObject(row.data),
    createdAt: row.created_at,
  };
}

interface HistoryDbRow {
  readonly id: number;
  readonly item_id: number | null;
  readonly episode_id: number | null;
  readonly event_type: string;
  readonly data: string;
  readonly created_at: string;
}

/**
 * Shared WHERE for listHistory/countHistory so pagination totals always
 * match the filtered rows. Title search joins `items` by itemId (item
 * title/sort title) and falls back to the event `data` JSON titles
 * (`title`, `releaseTitle`, `previous`, `next`) so events whose item was
 * deleted stay findable by the release title they carry.
 */
function historyFilter(options?: {
  readonly itemId?: number;
  readonly titleQuery?: string;
  readonly eventType?: string;
}): {
  readonly from: string;
  readonly conditions: readonly string[];
  readonly values: readonly SQLQueryBindings[];
} {
  const from = "FROM history h LEFT JOIN items i ON i.id = h.item_id";
  const conditions: string[] = [];
  const values: SQLQueryBindings[] = [];

  if (options?.itemId !== undefined) {
    conditions.push("h.item_id = ?");
    values.push(options.itemId);
  }

  if (options?.eventType !== undefined) {
    conditions.push("h.event_type = ?");
    values.push(options.eventType);
  }

  const titleQuery = options?.titleQuery?.trim() ?? "";
  if (titleQuery !== "") {
    const pattern = `%${titleQuery
      .replaceAll("\\", String.raw`\\`)
      .replaceAll("%", String.raw`\%`)
      .replaceAll("_", String.raw`\_`)}%`;
    conditions.push(
      `(LOWER(i.title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(i.sort_title) LIKE LOWER(?) ESCAPE '\\' OR CAST(json_extract(h.data, '$.title') AS TEXT) LIKE ? ESCAPE '\\' OR CAST(json_extract(h.data, '$.releaseTitle') AS TEXT) LIKE ? ESCAPE '\\' OR CAST(json_extract(h.data, '$.previous') AS TEXT) LIKE ? ESCAPE '\\' OR CAST(json_extract(h.data, '$.next') AS TEXT) LIKE ? ESCAPE '\\')`,
    );
    values.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  return { from, conditions, values };
}

function withError<Row extends ReasonRow>(row: Row, error: string): Row {
  return { ...row, error };
}

const clientRevisions = new WeakMap<Database, Map<number, number>>();

/** Changes whenever the client is edited, switched or deleted, through any repository. */
export function clientRevision(db: Database, id: number): number {
  return clientRevisions.get(db)?.get(id) ?? 0;
}

function reviseClient(db: Database, id: number): void {
  const revisions = clientRevisions.get(db) ?? new Map<number, number>();
  revisions.set(id, clientRevision(db, id) + 1);
  clientRevisions.set(db, revisions);
}

export function createDownloadRepository(db: Database): DownloadRepository {
  return {
    withRecordedReasons<Row extends ReasonRow>(rows: readonly Row[]): readonly Row[] {
      const needs = (row: Row): boolean => row.status === "failed" && row.itemId !== null && (row.error ?? "") === "";
      const itemIds = rows.filter((row) => needs(row)).map((row) => row.itemId);
      if (itemIds.length === 0) {
        return rows;
      }
      const events = db
        .query<{ itemId: number; title: unknown; reason: unknown }, [string]>(
          `SELECT item_id AS itemId, json_extract(data, '$.releaseTitle') AS title,
                  json_extract(data, '$.reason') AS reason
           FROM history
           WHERE event_type = 'failure' AND item_id IN (SELECT value FROM json_each(?))
           ORDER BY created_at, id`,
        )
        .all(JSON.stringify(itemIds));
      const reasons = new Map(
        events.flatMap(({ itemId, title, reason }) =>
          typeof title === "string" && typeof reason === "string"
            ? [[`${String(itemId)} ${title}`, reason] as const]
            : [],
        ),
      );
      return rows.map((row) => {
        const reason = needs(row) ? reasons.get(`${String(row.itemId)} ${row.releaseTitle}`) : undefined;
        return reason === undefined ? row : withError(row, reason);
      });
    },

    listDownloadClients(): readonly DownloadClientRow[] {
      const rows: DownloadClientDbRow[] = db
        .prepare("SELECT * FROM download_clients ORDER BY name")
        .all() as DownloadClientDbRow[];
      return rows.map((row) => mapDownloadClientRow(row));
    },

    findDownloadClient(id: number): DownloadClientRow | null {
      const row: DownloadClientDbRow | null = db
        .prepare("SELECT * FROM download_clients WHERE id = ?")
        .get(id) as DownloadClientDbRow | null;
      if (row === null || row === undefined) {
        return null;
      }
      return mapDownloadClientRow(row);
    },

    createDownloadClient(input: CreateDownloadClientInput): DownloadClientRow {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO download_clients (name, type, base_url, username, password, category_map, path_mapping, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.type,
          input.baseUrl,
          input.username,
          input.password,
          JSON.stringify(input.categoryMap),
          JSON.stringify(input.pathMapping),
          input.enabled ? 1 : 0,
          now,
          now,
        );
      const row = this.findDownloadClient(Number(result.lastInsertRowid));
      if (row === null) {
        throw new Error(`Failed to insert download client "${input.name}"`);
      }
      return row;
    },

    updateDownloadClient(id: number, input: UpdateDownloadClientInput): DownloadClientRow | null {
      const existing = this.findDownloadClient(id);
      if (existing === null) {
        return null;
      }
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE download_clients SET
          name = ?, type = ?, base_url = ?, username = ?, password = ?,
          category_map = ?, path_mapping = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        input.name ?? existing.name,
        input.type ?? existing.type,
        input.baseUrl ?? existing.baseUrl,
        input.username ?? existing.username,
        input.password ?? existing.password,
        JSON.stringify(input.categoryMap ?? existing.categoryMap),
        JSON.stringify(input.pathMapping ?? existing.pathMapping),
        (input.enabled ?? existing.enabled) ? 1 : 0,
        now,
        id,
      );
      reviseClient(db, id);
      return this.findDownloadClient(id);
    },

    hasDownloads(clientId: number): boolean {
      return db.prepare("SELECT 1 FROM downloads WHERE download_client_id = ? LIMIT 1").get(clientId) !== null;
    },

    deleteDownloadClient(id: number): boolean {
      reviseClient(db, id);
      const result = db.prepare("DELETE FROM download_clients WHERE id = ?").run(id);
      return (result.changes ?? 0) > 0;
    },

    createDownload(input: CreateDownloadInput): DownloadRow {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          // The indexer may have been removed since the release was found.
          `INSERT INTO downloads (item_id, episode_id, indexer_id, download_client_id, release_title, client_id, category, status, size, progress, error, grabbed_at, save_path, updated_at, replace_better, version_id)
           VALUES (?, ?, (SELECT id FROM indexers WHERE id = ?), ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?)`,
        )
        .run(
          input.itemId ?? null,
          input.episodeId ?? null,
          input.indexerId ?? null,
          input.downloadClientId,
          input.releaseTitle,
          input.clientId,
          input.category,
          input.status,
          input.size,
          now,
          input.savePath ?? "",
          now,
          input.replaceBetter === true ? 1 : 0,
          input.versionId ?? null,
        );
      const row = this.findDownload(Number(result.lastInsertRowid));
      if (row === null) {
        throw new Error(`Failed to insert download "${input.releaseTitle}"`);
      }
      return row;
    },

    findDownload(id: number): DownloadRow | null {
      const row: DownloadDbRow | null = db
        .prepare("SELECT * FROM downloads WHERE id = ?")
        .get(id) as DownloadDbRow | null;
      if (row === null || row === undefined) {
        return null;
      }
      return mapDownloadRow(row);
    },

    findDownloadByClientId(clientId: string): DownloadRow | null {
      const row: DownloadDbRow | null = db
        .prepare(
          // A torrent can be grabbed again after its first row was removed or
          // failed, so prefer the live row, then the newest.
          `SELECT * FROM downloads WHERE client_id = ? COLLATE NOCASE
           ORDER BY status IN ('deleted', 'failed'), id DESC LIMIT 1`,
        )
        .get(clientId) as DownloadDbRow | null;
      if (row === null || row === undefined) {
        return null;
      }
      return mapDownloadRow(row);
    },

    listDownloads(options?: { readonly status?: string; readonly itemId?: number }): readonly DownloadRow[] {
      const rows: DownloadDbRow[] = db
        .prepare("SELECT * FROM downloads ORDER BY grabbed_at DESC")
        .all() as DownloadDbRow[];
      return rows
        .map((row) => mapDownloadRow(row))
        .filter((download) => {
          if (options?.status !== undefined && download.status !== options.status) {
            return false;
          }
          if (options?.itemId !== undefined && download.itemId !== options.itemId) {
            return false;
          }
          return true;
        });
    },

    listDownloadsByItem(itemId: number): readonly DownloadRow[] {
      const rows: DownloadDbRow[] = db
        .query("SELECT * FROM downloads WHERE item_id = ? ORDER BY grabbed_at DESC")
        .all(itemId) as DownloadDbRow[];
      return rows.map((row) => mapDownloadRow(row));
    },

    lostImports(itemId: number): ReadonlySet<number> {
      const rows = db
        .query<{ id: number }, [number]>(
          `SELECT d.id FROM downloads d
           WHERE d.item_id = ? AND d.status = 'imported'
             AND NOT EXISTS (SELECT 1 FROM media_files WHERE source_download_id = d.id)
             AND CASE WHEN d.episode_id IS NULL
               THEN NOT EXISTS (SELECT 1 FROM media_files WHERE item_id = d.item_id)
               ELSE NOT EXISTS (SELECT 1 FROM episode_files WHERE episode_id = d.episode_id)
             END`,
        )
        .all(itemId);
      return new Set(rows.map((row) => row.id));
    },

    updateDownload(
      id: number,
      input: {
        readonly status?: string;
        readonly progress?: number;
        readonly size?: number;
        readonly error?: string;
        readonly attempts?: number;
        readonly completedAt?: string | null;
        readonly importedAt?: string | null;
        readonly savePath?: string;
        readonly clientId?: string;
      },
    ): DownloadRow | null {
      const existing = this.findDownload(id);
      if (existing === null) {
        return null;
      }
      const fields: string[] = [];
      const values: SQLQueryBindings[] = [];

      if (input.status !== undefined) {
        fields.push("status = ?");
        values.push(input.status);
        if (input.status !== existing.status) {
          // Paused, resumed or tried again: its time without progress starts anew.
          fields.push("idle_ms = 0");
        }
      }
      if (input.progress !== undefined) {
        fields.push("progress = ?");
        values.push(input.progress);
      }
      if (input.size !== undefined) {
        fields.push("size = ?");
        values.push(input.size);
      }
      if (input.error !== undefined) {
        fields.push("error = ?");
        values.push(input.error);
      }
      if (input.attempts !== undefined) {
        fields.push("attempts = ?");
        values.push(input.attempts);
      }
      if (input.completedAt !== undefined) {
        fields.push("completed_at = ?");
        values.push(input.completedAt);
      }
      if (input.importedAt !== undefined) {
        fields.push("imported_at = ?");
        values.push(input.importedAt);
      }
      if (input.savePath !== undefined) {
        fields.push("save_path = ?");
        values.push(input.savePath);
      }
      if (input.clientId !== undefined) {
        fields.push("client_id = ?");
        values.push(input.clientId);
      }

      if (fields.length > 0) {
        fields.push("updated_at = ?");
        values.push(new Date().toISOString());
        const statement = db.prepare(`UPDATE downloads SET ${fields.join(", ")} WHERE id = ?`);
        statement.run(...values, id);
      }
      return this.findDownload(id);
    },

    markImported(id: number): DownloadRow | null {
      return this.updateDownload(id, {
        status: "imported",
        importedAt: new Date().toISOString(),
      });
    },

    createHistory(input: CreateHistoryInput): HistoryRow {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO history (item_id, episode_id, event_type, data, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.itemId ?? null, input.episodeId ?? null, input.eventType, JSON.stringify(input.data ?? {}), now);
      const row: HistoryDbRow | null = db
        .prepare("SELECT * FROM history WHERE id = ?")
        .get(Number(result.lastInsertRowid)) as HistoryDbRow | null;
      if (row === null || row === undefined) {
        throw new Error(`Failed to insert history event "${input.eventType}"`);
      }
      return mapHistoryRow(row);
    },

    listHistory(options?: {
      readonly itemId?: number;
      readonly titleQuery?: string;
      readonly eventType?: string;
      readonly limit?: number;
      readonly offset?: number;
    }): readonly HistoryRow[] {
      const { from, conditions, values } = historyFilter(options);
      let sql = `SELECT h.* ${from}`;
      if (conditions.length > 0) {
        sql += ` WHERE ${conditions.join(" AND ")}`;
      }
      sql += " ORDER BY h.created_at DESC, h.id DESC";

      if (options?.limit !== undefined) {
        sql += ` LIMIT ${Math.trunc(options.limit)}`;
      }
      if (options?.offset !== undefined) {
        sql += ` OFFSET ${Math.trunc(options.offset)}`;
      }

      const rows: HistoryDbRow[] = db.prepare(sql).all(...values) as HistoryDbRow[];
      return rows.map((row) => mapHistoryRow(row));
    },

    countHistory(options?: {
      readonly itemId?: number;
      readonly titleQuery?: string;
      readonly eventType?: string;
    }): number {
      const { from, conditions, values } = historyFilter(options);
      let sql = `SELECT COUNT(*) AS total ${from}`;
      if (conditions.length > 0) {
        sql += ` WHERE ${conditions.join(" AND ")}`;
      }
      const row = db.prepare(sql).get(...values) as { total: number } | null;
      return row?.total ?? 0;
    },
  };
}
