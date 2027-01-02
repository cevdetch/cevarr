import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { TmdbError } from "./types";
import type {
  EpisodeDetails,
  FindResult,
  MetadataProvider,
  MovieDetails,
  MovieExternalIds,
  MovieSearchResult,
  SeasonDetails,
  SeriesDetails,
  SeriesExternalIds,
  SeriesSearchResult,
} from "./types";
import { TITLE_LANGUAGE } from "./languages";
import { fetchTmdbCollection, fetchTmdbList } from "./tmdb-lists";
import { mapTitles } from "./tmdb-titles";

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

function getCached(options: CacheOptions): { readonly payload: unknown; readonly stale: boolean } | null {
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
    year: releaseDate === null ? null : new Date(releaseDate).getUTCFullYear(),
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
    title: stringValue(item.name),
    airDate: optionalString(item.air_date),
    runtime: optionalNumber(item.runtime),
    overview: stringValue(item.overview),
    stillPath: optionalString(item.still_path) ?? "",
  };
}

function mapSeason(season: unknown): SeasonDetails | null {
  const item = isObject(season) ? season : {};
  const seasonNumber = optionalNumber(item.season_number);
  if (seasonNumber === null || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
    return null;
  }
  return {
    seasonNumber,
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
    year: releaseDate === null ? null : new Date(releaseDate).getUTCFullYear(),
    type: kind,
    posterPath: optionalString(item.poster_path),
  };
}

function mapMovieDetails(payload: unknown): MovieDetails {
  const item = isObject(payload) ? payload : {};
  const credits = isObject(item.credits) ? item.credits : {};
  const productionCompanies = Array.isArray(credits.production_companies) ? credits.production_companies : [];
  const studio =
    productionCompanies.length > 0 && isObject(productionCompanies[0]) ? stringValue(productionCompanies[0].name) : "";
  const releaseDate = optionalString(item.release_date);
  return {
    id: stringValue(item.id),
    title: stringValue(item.title ?? item.name),
    year: releaseDate === null ? null : new Date(releaseDate).getUTCFullYear(),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
    runtime: optionalNumber(item.runtime),
    releaseDate,
    studio,
    certification: "",
    ...mapTitles(item),
  };
}

function mapSeriesDetails(payload: unknown): SeriesDetails {
  const item = isObject(payload) ? payload : {};
  const seasons = Array.isArray(item.seasons) ? item.seasons : [];
  const seen = new Set<number>();
  return {
    id: stringValue(item.id),
    name: stringValue(item.name ?? item.title),
    firstAirDate: optionalString(item.first_air_date),
    overview: stringValue(item.overview),
    posterPath: optionalString(item.poster_path),
    seasons: seasons.flatMap((season) => {
      const mapped = mapSeason(season);
      if (mapped === null || seen.has(mapped.seasonNumber)) {
        return [];
      }
      seen.add(mapped.seasonNumber);
      return [mapped];
    }),
    ...mapTitles(item),
  };
}

/** The texts of `translated` where it has them, else the English ones. */
function mergeSeason(english: SeasonDetails, translated: SeasonDetails | undefined): SeasonDetails {
  return translated === undefined
    ? english
    : {
        ...english,
        title: translated.title === "" ? english.title : translated.title,
        overview: translated.overview === "" ? english.overview : translated.overview,
        posterPath: translated.posterPath ?? english.posterPath,
      };
}

/** TMDB names an untranslated episode by its number, such as "Épisode 5". */
function isPlaceholder({ title, overview, episodeNumber }: EpisodeDetails): boolean {
  return title === "" || (overview === "" && title.includes(String(episodeNumber)));
}

function mergeEpisode(english: EpisodeDetails, translated: EpisodeDetails | undefined): EpisodeDetails {
  return translated === undefined
    ? english
    : {
        ...english,
        title: isPlaceholder(translated) ? english.title : translated.title,
        overview: translated.overview === "" ? english.overview : translated.overview,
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
  /** What TMDB last said, and of which key, so that it ends with that key. */
  let judged: { readonly key: string; readonly state: "accepted" | "refused" } | null = null;

  function judgeKey(url: string, { ok, status }: Response): void {
    const key = new URL(url).searchParams.get("api_key") ?? "";
    if (status === 401 || status === 403) {
      judged = { key, state: "refused" };
    } else if (ok) {
      judged = { key, state: "accepted" };
    }
  }

  // Background refresh for stale cache entries — fires once per stale entry
  // and ignores its result so the UI never blocks on it.
  async function tmdbFetchAndCache(url: string, path: string, params: readonly [string, string][]): Promise<void> {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "Accept-Language": "en-US" },
      });
      judgeKey(url, response);
      if (!response.ok) {
        return;
      }
      const payload = await response.json();
      setCached({ db, endpoint: path, params, payload });
    } catch {
      // Best-effort refresh; ignore failures and keep serving stale data.
    }
  }

  function buildUrl(path: string, params: readonly [string, string][]): string {
    const apiKey = settings.getSecret("metadata.tmdbApiKey") ?? "";
    const searchParams = new URLSearchParams();
    for (const [key, value] of params) {
      searchParams.set(key, value);
    }
    if (apiKey !== "") {
      searchParams.set("api_key", apiKey);
    }
    return `${BASE_URL}${path}?${searchParams.toString()}`;
  }

  async function requestTmdbJson(url: string): Promise<unknown> {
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
        judgeKey(url, response);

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
        return await response.json();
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

  async function tmdbGetLive(path: string, query: readonly [string, string][]): Promise<unknown> {
    const url = buildUrl(path, [["language", TITLE_LANGUAGE], ...query]);
    const payload = await requestTmdbJson(url);
    return payload;
  }

  async function tmdbGet(
    path: string,
    query: readonly [string, string][],
    language = TITLE_LANGUAGE,
  ): Promise<unknown> {
    // Part of the cache key, so another language is another entry.
    const params: readonly [string, string][] = [["language", language], ...query];
    const url = buildUrl(path, params);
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
    const payload = await requestTmdbJson(url);
    setCached({ db, endpoint: path, params, payload });
    return payload;
  }

  /** Null when texts are shown in English, which every request returns anyway. */
  function translation(): string | null {
    const { metadataLanguage } = readCoreSettings(settings);
    return metadataLanguage === TITLE_LANGUAGE ? null : metadataLanguage;
  }

  /** One page in English and, when another language is chosen, in that one. */
  async function tmdbGetBoth(
    path: string,
    query: readonly [string, string][],
  ): Promise<{ readonly english: unknown; readonly translated: unknown }> {
    const language = translation();
    const [english, translated] = await Promise.all([
      tmdbGet(path, query),
      language === null ? null : tmdbGet(path, query, language),
    ]);
    return { english, translated };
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
      const { english, translated } = await tmdbGetBoth(`/movie/${id}`, [
        ["append_to_response", "credits,translations,alternative_titles"],
      ]);
      const movie = mapMovieDetails(english);
      if (translated === null) {
        return movie;
      }
      const { overview, posterPath } = mapMovieDetails(translated);
      return {
        ...movie,
        overview: overview === "" ? movie.overview : overview,
        posterPath: posterPath ?? movie.posterPath,
      };
    },

    searchSeries: async (query: string): Promise<SeriesSearchResult[]> => {
      const payload = await tmdbGet("/search/tv", [["query", query]]);
      const results = isObject(payload) && Array.isArray(payload.results) ? payload.results : [];
      return results.map((result) => mapSeriesSearchResult(result));
    },

    getSeries: async (id: string): Promise<SeriesDetails> => {
      const { english, translated } = await tmdbGetBoth(`/tv/${id}`, [
        ["append_to_response", "aggregate_credits,translations,alternative_titles"],
      ]);
      const series = mapSeriesDetails(english);
      if (translated === null) {
        return series;
      }
      const { overview, posterPath, seasons } = mapSeriesDetails(translated);
      return {
        ...series,
        overview: overview === "" ? series.overview : overview,
        posterPath: posterPath ?? series.posterPath,
        seasons: series.seasons.map((season) =>
          mergeSeason(
            season,
            seasons.find((entry) => entry.seasonNumber === season.seasonNumber),
          ),
        ),
      };
    },

    getSeasonEpisodes: async (id: string, seasonNumber: number): Promise<EpisodeDetails[]> => {
      const { english, translated } = await tmdbGetBoth(`/tv/${id}/season/${seasonNumber}`, []);
      const read = (payload: unknown): EpisodeDetails[] =>
        isObject(payload) && Array.isArray(payload.episodes)
          ? payload.episodes.map((episode) => mapEpisode(episode, seasonNumber))
          : [];
      const byNumber = new Map(read(translated).map((entry) => [entry.episodeNumber, entry]));
      return read(english).map((episode) => mergeEpisode(episode, byNumber.get(episode.episodeNumber)));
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

    getList: async (id: string) => {
      const result = await fetchTmdbList(tmdbGetLive, id);
      return result;
    },

    getCollection: async (id: string) => {
      const result = await fetchTmdbCollection(tmdbGetLive, id);
      return result;
    },

    keyState: () => (judged?.key === (settings.getSecret("metadata.tmdbApiKey") ?? "") ? judged.state : null),
  };
}
