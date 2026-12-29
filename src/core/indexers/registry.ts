import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { offeredProtocols } from "../downloads/client-protocol";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { IndexerRefusedError } from "./indexer-refused-error";
import { createTorznabAdapter } from "./torznab";
import type {
  CreateIndexerInput,
  IndexerAdapter,
  IndexerCategory,
  IndexerProtocol,
  IndexerRow,
  IndexerTest,
  Release,
  SearchOptions,
  UpdateIndexerInput,
} from "./types";
import { isLibraryModule } from "../libraries";
import type { LibraryModule } from "../libraries";
import { removeRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";

/** What the indexer itself says is wrong; null when it did not answer or gave no reason. */
function refusedReason(error: unknown): string | null {
  return error instanceof IndexerRefusedError ? error.message : null;
}

export interface IndexerRegistry {
  readonly add: (input: CreateIndexerInput) => IndexerRow;
  readonly update: (id: number, input: UpdateIndexerInput) => IndexerRow | null;
  /** Downloads and blocked releases that came from it stay. */
  readonly remove: (id: number) => RemovedRows | null;
  readonly findById: (id: number) => IndexerRow | null;
  readonly list: () => readonly IndexerRow[];
  /** Whether an enabled download client takes such releases. */
  readonly takes: (protocol: IndexerProtocol) => boolean;
  /** The ones to search; one whose releases no enabled download client takes is left out. */
  readonly enabled: () => readonly IndexerRow[];
  readonly adapterFor: (id: number) => IndexerAdapter | undefined;
  readonly setHealth: (id: number, consecutiveFailures: number, lastTestOk: boolean) => void;
  readonly test: (id: number, adapter: IndexerAdapter) => Promise<IndexerTest>;
  readonly select: (mediaType: LibraryModule) => readonly IndexerRow[];
  readonly search: (options: SearchOptions) => Promise<Release[]>;
}

interface IndexerDbRow {
  readonly id: number;
  readonly name: string;
  readonly url: string;
  readonly api_key: string | null;
  readonly enabled: number;
  readonly priority: number;
  readonly media_scope: string;
  readonly rate_limit_ms: number;
  readonly protocol: string;
  readonly consecutive_failures: number;
  readonly last_tested_at: string | null;
  readonly last_test_ok: number | null;
  readonly categories: string;
  readonly search_modes: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function parseMediaScope(value: string): IndexerRow["mediaScope"] {
  if (isLibraryModule(value) || value === "both") {
    return value;
  }
  return "both";
}

function parseJsonArray(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function parseCategoryArray(value: string): readonly IndexerCategory[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is IndexerCategory => {
    if (typeof item !== "object" || item === null) {
      return false;
    }
    const record = item as Record<string, unknown>;
    return typeof record.name === "string" && (record.id === null || typeof record.id === "string");
  });
}

function mapRow(row: IndexerDbRow): IndexerRow {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    apiKey: row.api_key,
    enabled: row.enabled !== 0,
    priority: row.priority,
    mediaScope: parseMediaScope(row.media_scope),
    rateLimitMs: row.rate_limit_ms,
    protocol: row.protocol === "usenet" ? "usenet" : "torrent",
    consecutiveFailures: row.consecutive_failures,
    lastTestedAt: row.last_tested_at,
    lastTestOk: row.last_test_ok === null ? null : row.last_test_ok !== 0,
    categories: parseCategoryArray(row.categories),
    searchModes: parseJsonArray(row.search_modes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createIndexerRegistry(db: Database, logger: Logger, settings: SettingsService): IndexerRegistry {
  const lastSearchAt = new Map<number, number>();

  async function waitForRateLimit(row: IndexerRow): Promise<void> {
    const { rateLimitMs } = row;
    if (rateLimitMs <= 0) {
      return;
    }
    const now = Date.now();
    const last = lastSearchAt.get(row.id) ?? 0;
    const wait = rateLimitMs - (now - last);
    if (wait > 0) {
      await Bun.sleep(wait);
    }
    lastSearchAt.set(row.id, Date.now());
  }

  function adapterForRow(row: IndexerRow): IndexerAdapter {
    return createTorznabAdapter({
      id: String(row.id),
      adapterName: row.name,
      url: row.url,
      apiKey: row.apiKey,
      mediaScope: row.mediaScope,
      protocol: row.protocol,
      logger,
      settings,
    });
  }

  function offered(): ReadonlySet<IndexerProtocol> {
    const clients = db.prepare<{ type: string }, []>("SELECT type FROM download_clients WHERE enabled = 1").all();
    return offeredProtocols(clients.map(({ type }) => ({ type, enabled: true })));
  }

  return {
    add(input: CreateIndexerInput): IndexerRow {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO indexers (name, url, api_key, enabled, priority, media_scope, rate_limit_ms, protocol, consecutive_failures, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.url,
          input.apiKey ?? null,
          input.enabled ? 1 : 0,
          input.priority,
          input.mediaScope,
          input.rateLimitMs,
          input.protocol ?? "torrent",
          0,
          now,
          now,
        );
      const row = db
        .prepare<IndexerDbRow, [number]>("SELECT * FROM indexers WHERE id = ?")
        .get(Number(result.lastInsertRowid));
      if (row === null || row === undefined) {
        throw new Error(`Failed to insert indexer "${input.name}"`);
      }
      return mapRow(row);
    },

    update(id: number, input: UpdateIndexerInput): IndexerRow | null {
      const existing = db.prepare<IndexerDbRow, [number]>("SELECT * FROM indexers WHERE id = ?").get(id);
      if (existing === null || existing === undefined) {
        return null;
      }
      const now = new Date().toISOString();
      const enabled = input.enabled ?? existing.enabled !== 0;
      // Another address is another indexer, of which the next sync knows more.
      const movesElsewhere = input.url !== undefined && input.url !== existing.url;
      db.prepare(
        `UPDATE indexers SET
          name = ?, url = ?, api_key = ?, enabled = ?, priority = ?,
          media_scope = ?, rate_limit_ms = ?, protocol = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        input.name ?? existing.name,
        input.url ?? existing.url,
        input.apiKey === undefined ? existing.api_key : input.apiKey,
        enabled ? 1 : 0,
        input.priority ?? existing.priority,
        input.mediaScope ?? existing.media_scope,
        input.rateLimitMs ?? existing.rate_limit_ms,
        input.protocol ?? (movesElsewhere ? "torrent" : existing.protocol),
        now,
        id,
      );
      return this.findById(id);
    },

    remove(id: number): RemovedRows | null {
      return removeRows(db, "indexers", id);
    },

    findById(id: number): IndexerRow | null {
      const row = db.prepare<IndexerDbRow, [number]>("SELECT * FROM indexers WHERE id = ?").get(id);
      return row === null || row === undefined ? null : mapRow(row);
    },

    list(): readonly IndexerRow[] {
      const rows = db.prepare<IndexerDbRow, []>("SELECT * FROM indexers ORDER BY priority DESC, name ASC").all();
      return rows.map((row) => mapRow(row));
    },

    takes(protocol: IndexerProtocol): boolean {
      return offered().has(protocol);
    },

    enabled(): readonly IndexerRow[] {
      const protocols = offered();
      return this.list().filter((row) => row.enabled && protocols.has(row.protocol));
    },

    setHealth(id: number, consecutiveFailures: number, lastTestOk: boolean): void {
      const now = new Date().toISOString();
      db.prepare(
        "UPDATE indexers SET consecutive_failures = ?, last_test_ok = ?, last_tested_at = ?, updated_at = ? WHERE id = ?",
      ).run(consecutiveFailures, lastTestOk ? 1 : 0, now, now, id);
    },

    async test(id: number, adapter: IndexerAdapter): Promise<IndexerTest> {
      const row = this.findById(id);
      if (row === null) {
        return { ok: false, reason: null };
      }
      let ok = false;
      let reason: string | null = null;
      let categories: readonly IndexerCategory[] = [];
      let searchModes: readonly string[] = [];
      try {
        const { categories: fetchedCategories, searchModes: fetchedSearchModes } = await adapter.fetchCaps();
        categories = fetchedCategories;
        searchModes = fetchedSearchModes;
        // Indexers describe themselves to anyone; only a search shows that they take the key.
        await adapter.rssFeed({});
        ok = true;
      } catch (error) {
        reason = refusedReason(error);
        logger.error("indexer test failed", { id, name: row.name, error });
      }
      const current = this.findById(id);
      if (current === null) {
        return { ok, reason };
      }
      const failures = ok ? 0 : current.consecutiveFailures + 1;
      this.setHealth(id, failures, ok);
      if (ok) {
        db.prepare(`UPDATE indexers SET categories = ?, search_modes = ?, updated_at = ? WHERE id = ?`).run(
          JSON.stringify(categories),
          JSON.stringify(searchModes),
          new Date().toISOString(),
          id,
        );
      }
      return { ok, reason };
    },

    adapterFor(id: number): IndexerAdapter | undefined {
      const row = this.findById(id);
      if (row === null) {
        return undefined;
      }
      return adapterForRow(row);
    },

    select(mediaType: LibraryModule): readonly IndexerRow[] {
      return this.enabled().filter((row) => {
        const adapter = adapterForRow(row);
        return adapter.supports(mediaType);
      });
    },

    async search(options: SearchOptions): Promise<Release[]> {
      const { maxConcurrentSearches } = readCoreSettings(settings);
      const candidates = this.select(options.mediaType);
      if (candidates.length === 0) {
        return [];
      }

      const indexerIds = new Set(options.indexerIds);
      const filtered =
        options.indexerIds === undefined ? candidates : candidates.filter((row) => indexerIds.has(row.id));

      const releases: Release[] = [];
      const seenKeys = new Set<string>();

      const queue = [...filtered];
      let index = 0;
      const pending = new Set(queue);

      const runWorker = async (): Promise<void> => {
        if (index >= queue.length) {
          return;
        }
        const row = queue[index];
        if (row === undefined) {
          return;
        }
        index += 1;

        const adapter = this.adapterFor(row.id);
        if (adapter?.supports(options.mediaType) !== true) {
          pending.delete(row);
          await runWorker();
          return;
        }

        await waitForRateLimit(row);

        try {
          const results = await adapter.search({
            query: options.query,
            mediaType: options.mediaType,
          });
          for (const release of results) {
            const key = release.infohash ?? release.guid;
            if (key !== null && seenKeys.has(key)) {
              continue;
            }
            if (key !== null) {
              seenKeys.add(key);
            }
            releases.push(release);
          }
        } catch (error) {
          logger.error("indexer search failed", {
            id: row.id,
            name: row.name,
            error,
          });
          // Not for a search that was reported as pending.
          if (pending.has(row)) {
            const reason = refusedReason(error);
            options.onFailure?.({ id: row.id, name: reason === null ? row.name : `${row.name} (${reason})` });
          }
        }
        pending.delete(row);
        await runWorker();
      };

      const workers: Promise<void>[] = [];
      for (let i = 0; i < maxConcurrentSearches; i += 1) {
        workers.push(runWorker());
      }
      const finished = Promise.all(workers);
      await (options.answerWithinMs === undefined
        ? finished
        : Promise.race([finished, Bun.sleep(options.answerWithinMs)]));
      for (const { id, name } of pending) {
        options.onPending?.({ id, name });
      }
      pending.clear();

      // A copy, since a search that runs on still adds to the list.
      return releases.toSorted((a, b) => b.seeders - a.seeders || b.peers - a.peers);
    },
  };
}
