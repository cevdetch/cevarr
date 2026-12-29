import { parseBaseUrl } from "../base-url";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import type { IndexerRegistry } from "./registry";
import type { IndexerProtocol, IndexerRow } from "./types";

type FetchList = (
  url: string,
  options?: { readonly headers: Readonly<Record<string, string>> },
) => Promise<Pick<Response, "ok" | "status" | "text">>;

/** An application that holds indexers of its own and offers a feed for each. */
export interface IndexerSource {
  readonly id: string;
  readonly name: string;
  readonly settings: { readonly url: string; readonly key: string };
  readonly list: (access: SourceAccess) => Promise<readonly SourceIndexer[]>;
  /** Whether this is the feed of one of its indexers. */
  readonly isFeed: (baseUrl: string, url: string) => boolean;
  /** The feed that searches all its indexers at once, when it has one. */
  readonly aggregateUrl?: (baseUrl: string) => string;
}

export interface SourceAccess {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch: FetchList;
}

export interface SourceIndexer {
  readonly name: string;
  readonly url: string;
  readonly protocol: IndexerProtocol;
}

export interface SourceSyncDeps {
  readonly indexers: IndexerRegistry;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly fetch?: FetchList;
}

export interface SourceSyncCounts {
  readonly added: number;
  readonly updated: number;
  readonly skipped: number;
  /** Not added, as no enabled download client takes their releases. */
  readonly usenet?: number;
}

export type SourceSyncResult =
  | ({ readonly ok: true } & SourceSyncCounts)
  | { readonly ok: false; readonly error: string };

/** An answer of the application that says what is wrong, in words for the admin. */
export class IndexerSourceError extends Error {
  public override readonly name = "IndexerSourceError";
}

/** The list comes from memory, without asking the sites. */
const LIST_TIMEOUT_MS = 15_000;

const fetchList: FetchList = async (url, options) => {
  const response = await globalThis.fetch(url, { ...options, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  return response;
};

/** Feeds answer with and without the last part, and dashboards copy the short form. */
export function sameFeedKey(url: string): string {
  return url
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\/api$/u, "")
    .toLowerCase();
}

function connection(source: IndexerSource, settings: SettingsService): Omit<SourceAccess, "fetch"> | null {
  const baseUrl = parseBaseUrl(settings.get(source.settings.url) ?? "");
  const apiKey = settings.getSecret(source.settings.key)?.trim() ?? "";
  return baseUrl === null || apiKey === "" ? null : { baseUrl, apiKey };
}

/** The rows that are feeds of single indexers of this source. */
export function sourceRows(
  source: IndexerSource,
  rows: readonly IndexerRow[],
  settings: SettingsService,
): readonly IndexerRow[] {
  const baseUrl = parseBaseUrl(settings.get(source.settings.url) ?? "");
  return baseUrl === null ? [] : rows.filter(({ url }) => source.isFeed(baseUrl, url));
}

/** The enabled row that searches all indexers of the source at once and so waits for the slowest. */
export function enabledAggregateRow(
  source: IndexerSource,
  rows: readonly IndexerRow[],
  settings: SettingsService,
): IndexerRow | undefined {
  const baseUrl = parseBaseUrl(settings.get(source.settings.url) ?? "");
  if (baseUrl === null || source.aggregateUrl === undefined) {
    return undefined;
  }
  const aggregate = sameFeedKey(source.aggregateUrl(baseUrl));
  return rows.find((row) => row.enabled && sameFeedKey(row.url) === aggregate);
}

function applyList(indexers: IndexerRegistry, found: readonly SourceIndexer[], apiKey: string): SourceSyncCounts {
  const known = new Map(indexers.list().map((row) => [sameFeedKey(row.url), row]));
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let usenet = 0;
  const takesUsenet = indexers.takes("usenet");
  for (const { name, url, protocol } of found) {
    const existing = known.get(sameFeedKey(url));
    if (existing === undefined && protocol === "usenet" && !takesUsenet) {
      usenet += 1;
    } else if (existing === undefined) {
      // The application checks its key on the feed of each indexer too.
      indexers.add({ name, url, apiKey, protocol, enabled: true, priority: 0, mediaScope: "both", rateLimitMs: 0 });
      added += 1;
    } else if (existing.apiKey === apiKey && existing.protocol === protocol) {
      skipped += 1;
    } else {
      indexers.update(existing.id, { apiKey, protocol });
      updated += 1;
    }
  }
  return { added, updated, skipped, ...(usenet === 0 ? {} : { usenet }) };
}

/**
 * Adds an indexer for every one the source has. One that is here already stays as the admin set it
 * up, apart from the API key and the protocol, which follow the source. No indexer is removed.
 */
export async function syncIndexers(source: IndexerSource, deps: SourceSyncDeps): Promise<SourceSyncResult> {
  const { indexers, settings, logger } = deps;
  const { id, name } = source;
  const access = connection(source, settings);
  if (access === null) {
    return { ok: false, error: `Enter the ${name} URL and API key first.` };
  }

  let found: readonly SourceIndexer[];
  try {
    found = await source.list({ ...access, fetch: deps.fetch ?? fetchList });
  } catch (error) {
    // The message alone: the error itself can hold the address with the key.
    logger.error(`${id} sync failed`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      error:
        error instanceof IndexerSourceError
          ? error.message
          : `${name} could not be reached. Check the URL and that it is running.`,
    };
  }

  const counts = applyList(indexers, found, access.apiKey);
  logger.info(`${id} sync finished`, { ...counts });
  return { ok: true, ...counts };
}

/** The daily sync; does nothing until the source is set up, and a failed sync fails the run. */
export async function sourceSyncJob(source: IndexerSource, deps: SourceSyncDeps): Promise<Record<string, unknown>> {
  const { settings } = deps;
  if ((settings.get(source.settings.url) ?? "") === "" || (settings.getSecret(source.settings.key) ?? "") === "") {
    return {};
  }
  const result = await syncIndexers(source, deps);
  if (!result.ok) {
    throw new Error(result.error);
  }
  const { ok: _ok, ...counts } = result;
  return counts;
}
