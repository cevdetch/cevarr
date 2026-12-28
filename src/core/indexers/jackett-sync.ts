import { parseBaseUrl } from "../base-url";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import type { IndexerRegistry } from "./registry";
import type { IndexerRow } from "./types";
import { childText, findChildren, parseXml } from "./xml";

export const JACKETT_KEYS = {
  url: "indexers.jackettUrl",
  apiKey: "indexers.jackettApiKey",
} as const;

/** The feed that searches every tracker at once. */
const AGGREGATE_ID = "all";

type FetchFeed = (url: string) => Promise<Pick<Response, "ok" | "status" | "text">>;

/** Jackett answers the list from memory, without asking the trackers. */
const LIST_TIMEOUT_MS = 15_000;

const fetchFeed: FetchFeed = async (url) => {
  const response = await globalThis.fetch(url, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  return response;
};

export interface JackettSyncDeps {
  readonly indexers: IndexerRegistry;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly fetch?: FetchFeed;
}

export interface JackettSyncCounts {
  readonly added: number;
  readonly updated: number;
  readonly skipped: number;
}

export type JackettSyncResult =
  | ({ readonly ok: true } & JackettSyncCounts)
  | { readonly ok: false; readonly error: string };

interface JackettTracker {
  readonly id: string;
  readonly name: string;
}

/** An answer of Jackett that says what is wrong, in words for the admin. */
class JackettError extends Error {
  public override readonly name = "JackettError";
}

function feedUrl(baseUrl: string, trackerId: string): string {
  return `${baseUrl}/api/v2.0/indexers/${encodeURIComponent(trackerId)}/results/torznab/api`;
}

/** Jackett answers with and without the last part, and its dashboard copies the short form. */
function sameFeedKey(url: string): string {
  return url
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\/api$/u, "")
    .toLowerCase();
}

/** The rows that are feeds of single trackers of the configured Jackett. */
export function jackettTrackerRows(
  rows: readonly IndexerRow[],
  settings: SettingsService,
): readonly IndexerRow[] {
  const baseUrl = parseBaseUrl(settings.get(JACKETT_KEYS.url) ?? "");
  if (baseUrl === null) {
    return [];
  }
  const prefix = `${baseUrl}/api/v2.0/indexers/`.toLowerCase();
  const aggregate = sameFeedKey(feedUrl(baseUrl, AGGREGATE_ID));
  return rows.filter(({ url }) => {
    const key = sameFeedKey(url);
    return key.startsWith(prefix) && key !== aggregate;
  });
}

/** The enabled row that searches all trackers at once and so waits for the slowest. */
export function enabledAggregateRow(
  rows: readonly IndexerRow[],
  settings: SettingsService,
): IndexerRow | undefined {
  const baseUrl = parseBaseUrl(settings.get(JACKETT_KEYS.url) ?? "");
  if (baseUrl === null) {
    return undefined;
  }
  const aggregate = sameFeedKey(feedUrl(baseUrl, AGGREGATE_ID));
  return rows.find((row) => row.enabled && sameFeedKey(row.url) === aggregate);
}

function readTrackers(body: string): readonly JackettTracker[] {
  const root = parseXml(body);
  if (root?.name === "error") {
    // Jackett reports a wrong key this way, with status 200.
    throw new JackettError(
      `Jackett answered: ${root.attributes.get("description") ?? "unknown error"}.`,
    );
  }
  if (root?.name !== "indexers") {
    throw new JackettError("The answer is not a list of trackers. Check the Jackett URL.");
  }
  const trackers = new Map<string, JackettTracker>();
  for (const node of findChildren(root, "indexer")) {
    const id = node.attributes.get("id") ?? "";
    if (id !== "" && node.attributes.get("configured") === "true") {
      trackers.set(id, { id, name: childText(node, "title").trim() || id });
    }
  }
  return [...trackers.values()];
}

async function fetchTrackers(
  baseUrl: string,
  apiKey: string,
  fetch: FetchFeed,
): Promise<readonly JackettTracker[]> {
  // The JSON list at /api/v2.0/indexers wants a dashboard session; this one takes the key.
  const query = new URLSearchParams({ apikey: apiKey, t: "indexers", configured: "true" });
  const response = await fetch(`${feedUrl(baseUrl, AGGREGATE_ID)}?${query.toString()}`);
  if (!response.ok) {
    throw new JackettError(`Jackett answered with status ${String(response.status)}.`);
  }
  return readTrackers(await response.text());
}

/**
 * Adds an indexer for every tracker configured in Jackett. A tracker that has one keeps it as the
 * admin set it up, apart from the API key, which follows Jackett's. No indexer is removed.
 */
export async function syncJackettIndexers(deps: JackettSyncDeps): Promise<JackettSyncResult> {
  const { indexers, settings, logger } = deps;
  const baseUrl = parseBaseUrl(settings.get(JACKETT_KEYS.url) ?? "");
  const apiKey = settings.getSecret(JACKETT_KEYS.apiKey)?.trim() ?? "";
  if (baseUrl === null || apiKey === "") {
    return { ok: false, error: "Enter the Jackett URL and API key first." };
  }

  let trackers: readonly JackettTracker[];
  try {
    trackers = await fetchTrackers(baseUrl, apiKey, deps.fetch ?? fetchFeed);
  } catch (error) {
    // The message alone: the error itself can hold the address with the key.
    logger.error("jackett sync failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      error:
        error instanceof JackettError
          ? error.message
          : "Jackett could not be reached. Check the URL and that it is running.",
    };
  }

  const known = new Map(indexers.list().map((row) => [sameFeedKey(row.url), row]));
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const tracker of trackers) {
    const url = feedUrl(baseUrl, tracker.id);
    const existing = known.get(sameFeedKey(url));
    if (existing === undefined) {
      indexers.add({
        name: tracker.name,
        url,
        // Jackett checks its key on the feed of each tracker too.
        apiKey,
        enabled: true,
        priority: 0,
        mediaScope: "both",
        rateLimitMs: 0,
      });
      added += 1;
    } else if (existing.apiKey === apiKey) {
      skipped += 1;
    } else {
      indexers.update(existing.id, { apiKey });
      updated += 1;
    }
  }
  logger.info("jackett sync finished", { added, updated, skipped });
  return { ok: true, added, updated, skipped };
}

/** The daily sync; does nothing until Jackett is set up, and a failed sync fails the run. */
export async function jackettSyncJob(deps: JackettSyncDeps): Promise<Record<string, unknown>> {
  const { settings } = deps;
  if (
    (settings.get(JACKETT_KEYS.url) ?? "") === "" ||
    (settings.getSecret(JACKETT_KEYS.apiKey) ?? "") === ""
  ) {
    return {};
  }
  const result = await syncJackettIndexers(deps);
  if (!result.ok) {
    throw new Error(result.error);
  }
  const { added, updated, skipped } = result;
  return { added, updated, skipped };
}
