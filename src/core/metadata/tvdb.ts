import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";

const BASE_URL = "https://api4.thetvdb.com/v4";
const REQUEST_TIMEOUT_MS = 10_000;
/** Episode lists are cached like TMDB payloads: 30 days. */
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Safety bound so a malformed `links.next` cannot page forever. */
const MAX_PAGES = 50;

export interface TvdbEpisode {
  readonly id: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly title: string;
  readonly airDate: string | null;
}

export interface TvdbClient {
  /** True when both the API key and PIN settings are present. */
  readonly configured: boolean;
  /**
   * Every episode of a series in the given season order ("default" is the
   * series' default order, usually aired order). Returns [] when TVDB is not
   * configured or the series is unknown — the overlay is best-effort.
   */
  readonly getSeriesEpisodes: (tvdbSeriesId: number, seasonType?: string) => Promise<TvdbEpisode[]>;
}

class TvdbError extends Error {
  public readonly status: number;

  public constructor(message: string, status: number) {
    super(message);
    this.name = "TvdbError";
    this.status = status;
  }
}

export interface TvdbClientOptions {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** What TheTVDB calls the fields that have another name here. */
const API_FIELDS = { episodeNumber: "number", title: "name", airDate: "aired" } as const;
/** The cache holds episodes as they are named here. */
const CACHE_FIELDS = { episodeNumber: "episodeNumber", title: "title", airDate: "airDate" } as const;

function mapEpisode(episode: unknown, fields: typeof API_FIELDS | typeof CACHE_FIELDS): TvdbEpisode | null {
  if (!isObject(episode)) {
    return null;
  }
  const id = optionalNumber(episode.id);
  const seasonNumber = optionalNumber(episode.seasonNumber);
  const episodeNumber = optionalNumber(episode[fields.episodeNumber]);
  if (id === null || seasonNumber === null || episodeNumber === null) {
    return null;
  }
  const absoluteNumber = optionalNumber(episode.absoluteNumber);
  const title = episode[fields.title];
  return {
    id,
    seasonNumber,
    episodeNumber,
    // Absolute numbers start at 1; anything lower says there is none.
    absoluteNumber: absoluteNumber !== null && absoluteNumber > 0 ? absoluteNumber : null,
    title: typeof title === "string" ? title : "",
    airDate: optionalString(episode[fields.airDate]),
  };
}

function episodesCacheKey(tvdbSeriesId: number, seasonType: string): string {
  return `tvdb:series/${tvdbSeriesId}/episodes/${seasonType}`;
}

/** Read the `exp` claim from a JWT without verifying it (expiry hint only). */
function tokenExpiryMs(token: string, now: number): number {
  const [, payload] = token.split(".");
  if (payload === undefined) {
    return now;
  }
  try {
    const decoded = Buffer.from(payload, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (isObject(parsed) && typeof parsed.exp === "number") {
      return parsed.exp * 1000;
    }
  } catch {
    // Fall through: treat as already expired.
  }
  return now;
}

export function createTvdbClient(options: TvdbClientOptions): TvdbClient {
  const { db, settings, logger, fetch: providedFetch, now: providedNow } = options;
  const fetchFn = providedFetch ?? globalThis.fetch;
  const now = providedNow ?? Date.now;

  let token: string | null = null;
  let tokenExpiresAt = 0;

  function credentials(): { readonly apiKey: string; readonly pin: string } {
    return {
      apiKey: settings.getSecret("metadata.tvdbApiKey") ?? "",
      pin: settings.getSecret("metadata.tvdbPin") ?? "",
    };
  }

  async function login(): Promise<string> {
    const { apiKey, pin } = credentials();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchFn(`${BASE_URL}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ apikey: apiKey, pin }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (response.status === 401 || response.status === 403) {
      throw new TvdbError("TVDB API key or PIN is invalid", response.status);
    }
    if (!response.ok) {
      throw new TvdbError(`TVDB login failed: ${response.status}`, response.status);
    }
    const payload: unknown = await response.json();
    const data = isObject(payload) && isObject(payload.data) ? payload.data : null;
    const freshToken = typeof data?.token === "string" ? data.token : null;
    if (freshToken === null || freshToken === "") {
      throw new TvdbError("TVDB login response carried no token", 502);
    }
    token = freshToken;
    tokenExpiresAt = tokenExpiryMs(freshToken, now());
    return freshToken;
  }

  // eslint-disable-next-line typescript/promise-function-async -- forwards to login()
  function bearerToken(): Promise<string> {
    if (token !== null && tokenExpiresAt > now()) {
      return Promise.resolve(token);
    }
    return login();
  }

  async function authedGet(url: string): Promise<unknown> {
    const doFetch = async (bearer: string): Promise<Response> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      try {
        return await fetchFn(url, {
          headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }
    };

    let response = await doFetch(await bearerToken());
    if (response.status === 401) {
      // Token rejected (revoked/rotated): drop it, log in again, retry once.
      token = null;
      tokenExpiresAt = 0;
      response = await doFetch(await login());
    }
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new TvdbError(`TVDB request failed: ${response.status}`, response.status);
    }
    return response.json();
  }

  function readCache(key: string): TvdbEpisode[] | null {
    const row = db
      .query<{ payload: string; fetched_at: string }, [string]>(
        "SELECT payload, fetched_at FROM metadata_cache WHERE key = ?",
      )
      .get(key);
    if (row === null || row === undefined) {
      return null;
    }
    const fetchedAt = new Date(row.fetched_at).getTime();
    if (Number.isNaN(fetchedAt) || now() - fetchedAt > CACHE_TTL_MS) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (!Array.isArray(parsed)) {
        return null;
      }
      const episodes: TvdbEpisode[] = [];
      for (const entry of parsed) {
        const episode = mapEpisode(entry, CACHE_FIELDS);
        if (episode !== null) {
          episodes.push(episode);
        }
      }
      return episodes;
    } catch {
      return null;
    }
  }

  function writeCache(key: string, episodes: readonly TvdbEpisode[]): void {
    db.prepare(
      "INSERT INTO metadata_cache (key, payload, fetched_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at",
    ).run(key, JSON.stringify(episodes), new Date(now()).toISOString());
  }

  async function fetchAllEpisodes(tvdbSeriesId: number, seasonType: string): Promise<TvdbEpisode[]> {
    const episodes: TvdbEpisode[] = [];
    // Follow the API's own `links.next` URLs (page arithmetic would break if
    // the page size ever changes); MAX_PAGES bounds a malformed chain.
    let url: string | null = `${BASE_URL}/series/${tvdbSeriesId}/episodes/${seasonType}?page=0`;
    let pages = 0;
    while (url !== null && pages < MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop -- links.next depends on this page
      const payload: unknown = await authedGet(url);
      if (payload === null) {
        return pages === 0 ? [] : episodes;
      }
      const root = isObject(payload) ? payload : {};
      const data = isObject(root.data) ? root.data : {};
      const rows = Array.isArray(data.episodes) ? data.episodes : [];
      for (const row of rows) {
        const episode = mapEpisode(row, API_FIELDS);
        if (episode !== null) {
          episodes.push(episode);
        }
      }
      const links = isObject(root.links) ? root.links : {};
      url = typeof links.next === "string" && links.next !== "" ? links.next : null;
      pages += 1;
    }
    return episodes;
  }

  // Settings changes apply on restart; "configured" is a construction-time
  // snapshot, like the login token's lifetime.
  const { apiKey, pin } = credentials();
  const isConfigured = apiKey !== "" && pin !== "";

  return {
    configured: isConfigured,
    async getSeriesEpisodes(tvdbSeriesId: number, seasonType = "default"): Promise<TvdbEpisode[]> {
      if (!isConfigured) {
        return [];
      }
      const key = episodesCacheKey(tvdbSeriesId, seasonType);
      const cached = readCache(key);
      if (cached !== null) {
        return cached;
      }
      try {
        const episodes = await fetchAllEpisodes(tvdbSeriesId, seasonType);
        writeCache(key, episodes);
        return episodes;
      } catch (error) {
        // Best-effort overlay: a TVDB outage must not break add/refresh.
        logger.warn("tvdb episode fetch failed", {
          tvdbSeriesId,
          seasonType,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    },
  };
}
