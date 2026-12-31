import type { ListSource } from "./types";

const POSITIVE_ID = /^[1-9]\d{0,9}$/u;
const TMDB_HOSTS = new Set(["themoviedb.org", "www.themoviedb.org"]);
const PATH_PATTERNS: Readonly<Record<ListSource, RegExp>> = {
  tmdb_list: /^\/list\/(?<id>[1-9]\d{0,9})(?:-[\w-]+)?\/?$/u,
  tmdb_collection: /^\/collection\/(?<id>[1-9]\d{0,9})(?:-[\w-]+)?\/?$/u,
};

export function parseListSource(value: string | null | undefined): ListSource | null {
  if (value === "tmdb_list" || value === "tmdb_collection") {
    return value;
  }
  return null;
}

/** Parses either a bare positive TMDB ID or a matching `https://themoviedb.org` URL. */
export function parseTmdbListRef(source: ListSource, raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  if (POSITIVE_ID.test(trimmed)) {
    return trimmed;
  }
  const url = URL.parse(trimmed);
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return null;
  }
  if (!TMDB_HOSTS.has(url.hostname.toLowerCase())) {
    return null;
  }
  const id = PATH_PATTERNS[source].exec(url.pathname)?.groups?.id;
  return id !== undefined && POSITIVE_ID.test(id) ? id : null;
}
