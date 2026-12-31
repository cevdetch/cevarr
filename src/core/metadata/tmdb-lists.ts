import { TmdbError } from "./types";
import type { TmdbListEntry, TmdbListItemKind, TmdbListResult } from "./types";

/** Hard caps so a huge or looping public list cannot exhaust memory or TMDB quota. */
export const MAX_LIST_PAGES = 20;
export const MAX_LIST_ITEMS = 500;

const POSITIVE_ID = /^[1-9]\d{0,9}$/u;

export type TmdbLiveGet = (path: string, query: readonly [string, string][]) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idOf(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && POSITIVE_ID.test(value) ? value : "";
}

function yearOfDate(value: unknown): number | null {
  if (typeof value !== "string" || value.length < 4) {
    return null;
  }
  const year = Number(value.slice(0, 4));
  return Number.isInteger(year) && year > 1800 ? year : null;
}

function kindOfEntry(item: Record<string, unknown>, fallback: TmdbListItemKind | null): TmdbListItemKind {
  const mediaType = textOf(item.media_type);
  if (mediaType === "movie") {
    return "movie";
  }
  if (mediaType === "tv") {
    return "series";
  }
  if (mediaType !== "") {
    return "other";
  }
  if (fallback !== null) {
    return fallback;
  }
  if (typeof item.title === "string" && item.title !== "") {
    return "movie";
  }
  if (typeof item.name === "string" && item.name !== "") {
    return "series";
  }
  return "other";
}

function mapEntry(raw: unknown, fallback: TmdbListItemKind | null): TmdbListEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = idOf(raw.id);
  if (id === "") {
    return null;
  }
  const type = kindOfEntry(raw, fallback);
  const title = textOf(raw.title) || textOf(raw.name) || `TMDB #${id}`;
  const date = type === "series" ? (raw.first_air_date ?? raw.release_date) : (raw.release_date ?? raw.first_air_date);
  return {
    id,
    type,
    title,
    year: yearOfDate(date),
    posterPath: typeof raw.poster_path === "string" ? raw.poster_path : null,
  };
}

function appendUnique(options: {
  readonly target: TmdbListEntry[];
  readonly seen: Set<string>;
  readonly rawItems: readonly unknown[];
  readonly fallback: TmdbListItemKind | null;
}): boolean {
  const { target, seen, rawItems, fallback } = options;
  let truncated = false;
  for (const raw of rawItems) {
    const entry = mapEntry(raw, fallback);
    if (entry === null) {
      continue;
    }
    const key = `${entry.type}:${entry.id}`;
    if (seen.has(key)) {
      continue;
    }
    if (target.length >= MAX_LIST_ITEMS) {
      truncated = true;
      break;
    }
    seen.add(key);
    target.push(entry);
  }
  return truncated;
}

function pageCountOf(payload: Record<string, unknown>): number {
  const totalPages = typeof payload.total_pages === "number" ? Math.floor(payload.total_pages) : 1;
  return Number.isFinite(totalPages) && totalPages > 1 ? totalPages : 1;
}

/** Reads a public TMDB list across pages without using the 30-day metadata cache. */
export async function fetchTmdbList(getLive: TmdbLiveGet, id: string): Promise<TmdbListResult> {
  if (!POSITIVE_ID.test(id)) {
    throw new TmdbError("Invalid TMDB list ID.", 400);
  }
  const entries: TmdbListEntry[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let name = `TMDB list ${id}`;
  let totalPages = 1;

  for (let page = 1; page <= totalPages && page <= MAX_LIST_PAGES; page += 1) {
    // eslint-disable-next-line eslint/no-await-in-loop -- pages are read sequentially and stop at total_pages or MAX_LIST_ITEMS
    const payload = await getLive(`/list/${id}`, [["page", String(page)]]);
    if (!isRecord(payload)) {
      throw new TmdbError("TMDB list response could not be read.", 502);
    }
    if (page === 1) {
      name = textOf(payload.name) || name;
      totalPages = pageCountOf(payload);
    }
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (appendUnique({ target: entries, seen, rawItems: items, fallback: null })) {
      truncated = true;
      break;
    }
    if (items.length === 0) {
      break;
    }
  }
  if (totalPages > MAX_LIST_PAGES) {
    truncated = true;
  }
  return { id, name, entries, truncated };
}

/** Reads a TMDB collection without using the 30-day metadata cache. */
export async function fetchTmdbCollection(getLive: TmdbLiveGet, id: string): Promise<TmdbListResult> {
  if (!POSITIVE_ID.test(id)) {
    throw new TmdbError("Invalid TMDB collection ID.", 400);
  }
  const payload = await getLive(`/collection/${id}`, []);
  if (!isRecord(payload)) {
    throw new TmdbError("TMDB collection response could not be read.", 502);
  }
  const entries: TmdbListEntry[] = [];
  const seen = new Set<string>();
  const parts = Array.isArray(payload.parts) ? payload.parts : [];
  const truncated = appendUnique({ target: entries, seen, rawItems: parts, fallback: "movie" });
  return {
    id,
    name: textOf(payload.name) || `TMDB collection ${id}`,
    entries,
    truncated,
  };
}
