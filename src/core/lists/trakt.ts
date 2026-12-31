import { MAX_LIST_ITEMS, MAX_LIST_PAGES } from "../metadata/tmdb-lists";
import type { TmdbListEntry, TmdbListResult } from "../metadata/types";
import type { SettingsService } from "../settings";
import { parseTraktListRef } from "./parse";

/** Public Trakt v2 list and watchlist reader using an admin-entered Client ID (`secret: true`). */

export const TRAKT_CLIENT_ID_KEY = "lists.traktClientId";
const TRAKT_API_BASE = "https://api.trakt.tv";
const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_LIMIT = 100;
const MAX_RETRY_WAIT_MS = 30_000;
const MAX_ATTEMPTS = 3;

export type TraktFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class TraktError extends Error {
  public readonly status: number;
  public readonly isInvalidKey: boolean;

  public constructor(message: string, status: number, isInvalidKey = false) {
    super(message);
    this.name = "TraktError";
    this.status = status;
    this.isInvalidKey = isInvalidKey;
  }
}

export function hasTraktClientId(settings: SettingsService): boolean {
  return (settings.getSecret(TRAKT_CLIENT_ID_KEY) ?? "") !== "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function mapTraktItem(raw: unknown, itemType: "movie" | "series"): TmdbListEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const key = itemType === "movie" ? "movie" : "show";
  const media = raw[key];
  if (!isRecord(media)) {
    return null;
  }
  const ids = isRecord(media.ids) ? media.ids : null;
  const tmdbId = positiveInt(ids?.tmdb);
  if (tmdbId === null) {
    return null;
  }
  const title = typeof media.title === "string" && media.title !== "" ? media.title : `TMDB #${String(tmdbId)}`;
  return {
    id: String(tmdbId),
    type: itemType,
    title,
    year: positiveInt(media.year),
    posterPath: null,
  };
}

function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header !== null && header.trim() !== "") {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_WAIT_MS, seconds * 1000);
    }
  }
  return Math.min(MAX_RETRY_WAIT_MS, 1000 * 2 ** attempt);
}

async function requestTraktPage(options: {
  readonly url: string;
  readonly clientId: string;
  readonly fetchFn: TraktFetch;
  readonly sleepFn: (ms: number) => Promise<void>;
}): Promise<{ readonly items: readonly unknown[]; readonly pageCount: number | null }> {
  const { url, clientId, fetchFn, sleepFn } = options;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- retries sequentially with backoff
      const response = await fetchFn(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Cevarr",
          "trakt-api-version": "2",
          "trakt-api-key": clientId,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        // eslint-disable-next-line eslint/no-await-in-loop -- releases non-OK body before retrying or throwing
        await response.body?.cancel();
        if (response.status === 403) {
          throw new TraktError("Trakt rejected the Client ID.", 403, true);
        }
        if (response.status === 401) {
          throw new TraktError("That Trakt list or watchlist is private.", 401);
        }
        if (response.status === 429 && attempt < MAX_ATTEMPTS) {
          // eslint-disable-next-line eslint/no-await-in-loop -- waits out rate limit before retry
          await sleepFn(retryDelayMs(response, attempt));
          continue;
        }
        throw new TraktError(
          response.status === 429
            ? "Trakt rate limited the request."
            : `Trakt request failed: ${String(response.status)}`,
          response.status,
        );
      }
      // eslint-disable-next-line eslint/no-await-in-loop -- parses successful page response
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) {
        throw new TraktError("Trakt response could not be read.", 502);
      }
      const headerCount = Number(response.headers.get("x-pagination-page-count"));
      const pageCount = Number.isInteger(headerCount) && headerCount > 0 ? headerCount : null;
      return { items: payload, pageCount };
    } catch (error) {
      if (error instanceof TraktError) {
        throw error;
      }
      throw new TraktError("Trakt could not be reached.", 502);
    }
  }
  throw new TraktError("Trakt request failed.", 502);
}

function appendEntries(options: {
  readonly target: TmdbListEntry[];
  readonly seen: Set<string>;
  readonly rawItems: readonly unknown[];
  readonly itemType: "movie" | "series";
}): boolean {
  const { target, seen, rawItems, itemType } = options;
  for (const raw of rawItems) {
    const entry = mapTraktItem(raw, itemType);
    if (entry === null) {
      continue;
    }
    const key = `${entry.type}:${entry.id}`;
    if (seen.has(key)) {
      continue;
    }
    if (target.length >= MAX_LIST_ITEMS) {
      return true;
    }
    seen.add(key);
    target.push(entry);
  }
  return false;
}

function pageStopState(input: {
  readonly page: number;
  readonly itemCount: number;
  readonly knownPageCount: number | null;
}): { readonly done: boolean; readonly truncated: boolean } {
  const { page, itemCount, knownPageCount } = input;
  if (knownPageCount !== null) {
    if (itemCount === 0) {
      return { done: true, truncated: page < knownPageCount };
    }
    return { done: page >= knownPageCount, truncated: false };
  }
  if (itemCount < PAGE_LIMIT) {
    return { done: true, truncated: false };
  }
  return { done: page >= MAX_LIST_PAGES, truncated: page >= MAX_LIST_PAGES };
}

function traktListPath(
  source: "trakt_list" | "trakt_watchlist",
  externalId: string,
  itemType: "movie" | "series",
): string {
  if (source === "trakt_list") {
    return `/${externalId}/items/${itemType === "movie" ? "movie" : "show"}`;
  }
  return `/${externalId}/${itemType === "movie" ? "movies" : "shows"}`;
}

/** Reads a public Trakt list or watchlist for one library item type, skipping entries without TMDB IDs. */
export async function fetchTraktList(options: {
  readonly clientId: string;
  readonly source: "trakt_list" | "trakt_watchlist";
  readonly externalId: string;
  readonly itemType: "movie" | "series";
  readonly fetch?: TraktFetch;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<TmdbListResult> {
  const { clientId, source, externalId, itemType } = options;
  if (parseTraktListRef(source, externalId) !== externalId) {
    throw new TraktError("Invalid Trakt list reference.", 400);
  }
  if (clientId.trim() === "") {
    throw new TraktError("Trakt Client ID is missing.", 403, true);
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  const sleepFn =
    options.sleep ??
    (async (ms: number): Promise<void> => {
      await Bun.sleep(ms);
    });
  const basePath = traktListPath(source, externalId, itemType);

  const entries: TmdbListEntry[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let knownPageCount: number | null = null;

  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    const url = `${TRAKT_API_BASE}${basePath}?page=${String(page)}&limit=${String(PAGE_LIMIT)}`;
    // eslint-disable-next-line eslint/no-await-in-loop -- reads Trakt pages sequentially
    const result = await requestTraktPage({ url, clientId, fetchFn, sleepFn });
    if (result.pageCount !== null) {
      knownPageCount = result.pageCount;
    }
    if (appendEntries({ target: entries, seen, rawItems: result.items, itemType })) {
      truncated = true;
      break;
    }
    const step = pageStopState({ page, itemCount: result.items.length, knownPageCount });
    if (step.truncated) {
      truncated = true;
    }
    if (step.done) {
      break;
    }
  }
  if (knownPageCount !== null && knownPageCount > MAX_LIST_PAGES) {
    truncated = true;
  }
  const name = source === "trakt_watchlist" ? `Trakt watchlist (${externalId})` : `Trakt list (${externalId})`;
  return { id: externalId, name, entries, truncated };
}
