import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import {
  type EpisodeDetails,
  type FindResult,
  type MovieDetails,
  type MovieSearchResult,
  type SeasonDetails,
  type SeriesDetails,
  type MovieExternalIds,
  type SeriesExternalIds,
  type SeriesSearchResult,
  TmdbError,
  type MetadataProvider,
} from "./types";

const BASE_URL = "https://api.themoviedb.org/3";
const REQUEST_TIMEOUT_MS = 10_000;

async function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

// 30 days: serve a cached entry without revalidation.
const FRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 6 months: after the fresh TTL expires, serve stale while a background job
// refreshes it; entries older than this are dropped.
const STALE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

function cacheKey(endpoint: string, params: readonly [string, string][]): string {
  const encoded = params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
  return `tmdb:${endpoint}?${encoded}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value);
}

function optionalString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  return null;
}

function optionalNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return value;
  }
  return null;
}

/** Null as well for the empty string TMDB sends when it knows no id. */
function parseImdbId(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

interface CacheOptions {
  readonly db: Database;
  readonly endpoint: string;
  readonly params: readonly [string, string][];
  readonly now: () => number;
}

function getCached(
  options: CacheOptions,
): { readonly payload: unknown; readonly stale: boolean } | null {
  const key = cacheKey(options.endpoint, options.params);
  const row = options.db
    .query<{ payload: string; fetched_at: string }, [string]>(
      "SELECT payload, fetched_at FROM metadata_cache WHERE key = ?",
    )
    .get(key);
  if (row === null) {
    return null;
  }
  const fetchedAt = new Date(row.fetched_at).getTime();
  if (Number.isNaN(fetchedAt)) {
    return null;
  }
  const ageMs = options.now() - fetchedAt;
  if (ageMs > STALE_TTL_MS) {
    return null;
  }
  try {
    return { payload: JSON.parse(row.payload), stale: ageMs > FRESH_TTL_MS };
  } catch {
    return null;
  }
}

function setCached(options: {
  readonly db: Database;
  readonly endpoint: string;
  readonly params: readonly [string, string][];
  readonly payload: unknown;
}): void {
  const key = cacheKey(options.endpoint, options.params);
  const fetchedAt = new Date().toISOString();
  options.db
    .prepare(
      "INSERT INTO metadata_cache (key, payload, fetched_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at",
    )
    .run(key, JSON.stringify(options.payload), fetchedAt);
}

function mapMovieSearchResult(result: unknown): MovieSearchResult {
  const item = isObject(result) ? result : {};
  const releaseDate = optionalString(item.release_date);
  return {
    id: stringValue(item.id),
    title: stringValue(item.title ?? item.name),
    year: releaseDate === null ? null : new Date(releaseDate).getFullYear(),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
  };
}

function mapSeriesSearchResult(result: unknown): SeriesSearchResult {
  const item = isObject(result) ? result : {};
  return {
    id: stringValue(item.id),
    name: stringValue(item.name ?? item.title),
    firstAirDate: optionalString(item.first_air_date),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
  };
}

function mapEpisode(episode: unknown, seasonNumber: number): EpisodeDetails {
  const item = isObject(episode) ? episode : {};
  return {
    seasonNumber,
    episodeNumber: optionalNumber(item.episode_number) ?? 0,
    // TMDB carries no absolute numbering; the TVDB overlay supplies it.
    absoluteNumber: null,
    title: stringValue(item.name),
    airDate: optionalString(item.air_date),
    overview: stringValue(item.overview),
    stillPath: optionalString(item.still_path) ?? "",
  };
}

function mapSeason(season: unknown): SeasonDetails {
  const item = isObject(season) ? season : {};
  return {
    seasonNumber: optionalNumber(item.season_number) ?? 0,
    title: stringValue(item.name),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
  };
}

function findResultFromPayload(payload: unknown, kind: "movie" | "series"): FindResult {
  const item = isObject(payload) ? payload : {};
  const releaseDate = optionalString(item.release_date ?? item.first_air_date);
  return {
    id: stringValue(item.id),
    title: stringValue(item.title ?? item.name),
    year: releaseDate === null ? null : new Date(releaseDate).getFullYear(),
    type: kind,
    posterPath: optionalString(item.poster_path),
  };
}

function mapMovieDetails(payload: unknown): MovieDetails {
  const item = isObject(payload) ? payload : {};
  const credits = isObject(item.credits) ? item.credits : {};
  const productionCompanies = Array.isArray(credits.production_companies)
    ? credits.production_companies
    : [];
  const studio =
    productionCompanies.length > 0 && isObject(productionCompanies[0])
      ? stringValue(productionCompanies[0].name)
      : "";
  const releaseDate = optionalString(item.release_date);
  return {
    id: stringValue(item.id),
    title: stringValue(item.title ?? item.name),
    year: releaseDate === null ? null : new Date(releaseDate).getFullYear(),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
    runtime: optionalNumber(item.runtime),
    releaseDate,
    studio,
    certification: "",
  };
}

function mapSeriesDetails(payload: unknown): SeriesDetails {
  const item = isObject(payload) ? payload : {};
  const seasons = Array.isArray(item.seasons) ? item.seasons : [];
  return {
    id: stringValue(item.id),
    name: stringValue(item.name ?? item.title),
    firstAirDate: optionalString(item.first_air_date),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
    seasons: seasons.map((season) => mapSeason(season)),
  };
}

export interface TmdbClientOptions {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

export function createTmdbClient(options: TmdbClientOptions): MetadataProvider {
  const { db, settings, logger: _logger, fetch: providedFetch, now: providedNow } = options;
  const fetch = providedFetch ?? globalThis.fetch;
  const now = providedNow ?? Date.now;

  // Background refresh for stale cache entries — fires once per stale entry
  // and ignores its result so the UI never blocks on it.
  async function tmdbFetchAndCache(
    url: string,
    path: string,
    params: readonly [string, string][],
  ): Promise<void> {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "Accept-Language": "en-US" },
      });
      if (!response.ok) {
        return;
      }
      const payload = await response.json();
      setCached({ db, endpoint: path, params, payload });
    } catch {
      // Best-effort refresh; ignore failures and keep serving stale data.
    }
  }

  async function tmdbGet(path: string, params: readonly [string, string][]): Promise<unknown> {
    const apiKey = settings.getSecret("metadata.tmdbApiKey") ?? "";
    const searchParams = new URLSearchParams();
    searchParams.set("language", settings.get("general.timezone") ?? "en-US");
    for (const [key, value] of params) {
      searchParams.set(key, value);
    }
    if (apiKey !== "") {
      searchParams.set("api_key", apiKey);
    }

    const url = `${BASE_URL}${path}?${searchParams.toString()}`;
    const cached = getCached({ db, endpoint: path, params, now });
    if (cached !== null) {
      // Serve fresh entries immediately. Serve stale entries immediately too
      // and refresh them in the background so the UI never blocks on TMDB.
      if (cached.stale) {
        // Fire-and-forget background refresh; never block the UI on TMDB.
        // eslint-disable-next-line typescript/no-floating-promises -- fire-and-forget
        tmdbFetchAndCache(url, path, params);
      }
      return cached.payload;
    }

    let attempts = 0;
    let lastError: Error | null = null;
    while (attempts < 3) {
      attempts += 1;
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
        }, REQUEST_TIMEOUT_MS);
        const response = await fetch(url, {
          headers: { Accept: "application/json", "Accept-Language": "en-US" },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (response.status === 401 || response.status === 403) {
          throw new TmdbError("TMDB API key is invalid or missing", response.status, true);
        }
        if (response.status === 429) {
          const retryAfter = response.headers.get("retry-after");
          const waitMs = retryAfter ? Number(retryAfter) * 1000 : 1000 * 2 ** attempts;
          lastError = new TmdbError(`TMDB rate limited, retrying in ${waitMs}ms`, response.status);
          await sleep(waitMs);
          continue;
        }
        if (!response.ok) {
          throw new TmdbError(`TMDB request failed: ${response.status}`, response.status);
        }

        const payload = await response.json();
        setCached({ db, endpoint: path, params, payload });
        return payload;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (error instanceof TmdbError && error.isInvalidKey) {
          throw error;
        }
        if (error instanceof Error && error.name === "AbortError") {
          await sleep(500 * attempts);
          continue;
        }
        throw error;
      }
    }
    throw lastError ?? new TmdbError("TMDB request failed after retries", 502);
  }

  return {
    searchMovies: async (query: string, year?: number): Promise<MovieSearchResult[]> => {
      const params: [string, string][] = [["query", query]];
      if (year !== undefined) {
        params.push(["year", String(year)]);
      }
      const payload = await tmdbGet("/search/movie", params);
      const results = isObject(payload) && Array.isArray(payload.results) ? payload.results : [];
      return results.map((result) => mapMovieSearchResult(result));
    },

    getMovie: async (id: string): Promise<MovieDetails> => {
      const payload = await tmdbGet(`/movie/${id}`, [["append_to_response", "credits"]]);
      return mapMovieDetails(payload);
    },

    searchSeries: async (query: string): Promise<SeriesSearchResult[]> => {
      const payload = await tmdbGet("/search/tv", [["query", query]]);
      const results = isObject(payload) && Array.isArray(payload.results) ? payload.results : [];
      return results.map((result) => mapSeriesSearchResult(result));
    },

    getSeries: async (id: string): Promise<SeriesDetails> => {
      const payload = await tmdbGet(`/tv/${id}`, [["append_to_response", "aggregate_credits"]]);
      return mapSeriesDetails(payload);
    },

    getSeasonEpisodes: async (id: string, seasonNumber: number): Promise<EpisodeDetails[]> => {
      const payload = await tmdbGet(`/tv/${id}/season/${seasonNumber}`, []);
      const episodes = isObject(payload) && Array.isArray(payload.episodes) ? payload.episodes : [];
      return episodes.map((episode) => mapEpisode(episode, seasonNumber));
    },

    getMovieExternalIds: async (id: string): Promise<MovieExternalIds> => {
      const payload = await tmdbGet(`/movie/${id}/external_ids`, []);
      const item = isObject(payload) ? payload : {};
      return { imdbId: parseImdbId(item.imdb_id) };
    },

    getSeriesExternalIds: async (id: string): Promise<SeriesExternalIds> => {
      const payload = await tmdbGet(`/tv/${id}/external_ids`, []);
      const item = isObject(payload) ? payload : {};
      const tvdbId = optionalNumber(item.thetvdb_id);
      return {
        imdbId: parseImdbId(item.imdb_id),
        tvdbId: tvdbId !== null && tvdbId > 0 ? tvdbId : null,
      };
    },

    findById: async (provider: "tvdb" | "imdb", id: string): Promise<FindResult> => {
      const source = provider === "tvdb" ? "tvdb_id" : "imdb_id";
      const payload = await tmdbGet(`/find/${id}`, [["external_source", source]]);
      const item = isObject(payload) ? payload : {};
      const movieResults = Array.isArray(item.movie_results) ? item.movie_results : [];
      const tvResults = Array.isArray(item.tv_results) ? item.tv_results : [];
      if (movieResults.length > 0) {
        return findResultFromPayload(movieResults[0], "movie");
      }
      if (tvResults.length > 0) {
        return findResultFromPayload(tvResults[0], "series");
      }
      throw new TmdbError(`No TMDB match for ${provider} id ${id}`, 404);
    },
  };
}
