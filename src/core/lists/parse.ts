import { isTraktSource } from "./types";
import type { ListSource } from "./types";

const POSITIVE_ID = /^[1-9]\d{0,9}$/u;
const TMDB_HOSTS = new Set(["themoviedb.org", "www.themoviedb.org"]);
const TRAKT_HOSTS = new Set(["trakt.tv", "www.trakt.tv", "app.trakt.tv"]);
const TRAKT_USER = /^[\w.-]{1,64}$/u;
const TRAKT_SLUG = /^[\w-]{1,128}$/u;

const TMDB_PATH_PATTERNS: Readonly<Record<"tmdb_list" | "tmdb_collection", RegExp>> = {
  tmdb_list: /^\/list\/(?<id>[1-9]\d{0,9})(?:-[^/]+)?\/?$/u,
  tmdb_collection: /^\/collection\/(?<id>[1-9]\d{0,9})(?:-[^/]+)?\/?$/u,
};
const TRAKT_USER_LIST = /^\/?users\/(?<user>[^/]+)\/lists\/(?<slug>[^/]+)\/?$/u;
const TRAKT_NUMERIC_LIST = /^\/?lists\/(?<id>[1-9]\d{0,9})\/?$/u;
const TRAKT_WATCHLIST = /^\/?users\/(?<user>[^/]+)\/watchlist\/?$/u;

export function parseListSource(value: string | null | undefined): ListSource | null {
  if (value === "tmdb_list" || value === "tmdb_collection" || value === "trakt_list" || value === "trakt_watchlist") {
    return value;
  }
  return null;
}

function safeTraktSegment(value: string | undefined, pattern: RegExp): string | null {
  if (value === undefined || value === "." || value === ".." || value.includes("..")) {
    return null;
  }
  return pattern.test(value) ? value : null;
}

function parseTrustedHttpsUrl(raw: string, hosts: ReadonlySet<string>): URL | null {
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return null;
  }
  if (!hosts.has(url.hostname.toLowerCase()) || url.pathname.includes("..")) {
    return null;
  }
  return url;
}

/** Parses either a bare positive TMDB ID or a matching `https://themoviedb.org` URL. */
export function parseTmdbListRef(source: "tmdb_list" | "tmdb_collection", raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  if (POSITIVE_ID.test(trimmed)) {
    return trimmed;
  }
  const url = parseTrustedHttpsUrl(trimmed, TMDB_HOSTS);
  if (url === null) {
    return null;
  }
  const id = TMDB_PATH_PATTERNS[source].exec(url.pathname)?.groups?.id;
  return id !== undefined && POSITIVE_ID.test(id) ? id : null;
}

function parseTraktListPath(pathname: string): string | null {
  const userMatch = TRAKT_USER_LIST.exec(pathname)?.groups;
  if (userMatch !== undefined) {
    const user = safeTraktSegment(userMatch.user, TRAKT_USER);
    const slug = safeTraktSegment(userMatch.slug, TRAKT_SLUG);
    return user !== null && slug !== null ? `users/${user}/lists/${slug}` : null;
  }
  const idMatch = TRAKT_NUMERIC_LIST.exec(pathname)?.groups?.id;
  return idMatch !== undefined && POSITIVE_ID.test(idMatch) ? `lists/${idMatch}` : null;
}

function parseTraktWatchlistRef(trimmed: string): string | null {
  const pathname = trimmed.includes("://") ? parseTrustedHttpsUrl(trimmed, TRAKT_HOSTS)?.pathname : trimmed;
  if (pathname === undefined) {
    return null;
  }
  const candidate = TRAKT_WATCHLIST.exec(pathname)?.groups?.user ?? (trimmed.includes("://") ? undefined : trimmed);
  const user = safeTraktSegment(candidate, TRAKT_USER);
  return user === null ? null : `users/${user}/watchlist`;
}

/** Parses a public Trakt list/watchlist URL or shorthand into a canonical API path fragment. */
export function parseTraktListRef(source: "trakt_list" | "trakt_watchlist", raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("..") || /\s/u.test(trimmed)) {
    return null;
  }
  if (source === "trakt_watchlist") {
    return parseTraktWatchlistRef(trimmed);
  }
  if (POSITIVE_ID.test(trimmed)) {
    return `lists/${trimmed}`;
  }
  if (!trimmed.includes("://")) {
    return parseTraktListPath(trimmed);
  }
  const url = parseTrustedHttpsUrl(trimmed, TRAKT_HOSTS);
  return url === null ? null : parseTraktListPath(url.pathname);
}

export function parseListRef(source: ListSource, raw: string): string | null {
  return isTraktSource(source) ? parseTraktListRef(source, raw) : parseTmdbListRef(source, raw);
}
