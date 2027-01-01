import type { Database } from "bun:sqlite";
import { isLibraryModule, itemPath, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";

export type WatchedTargetKey =
  | { readonly kind: "item"; readonly itemId: number }
  | { readonly kind: "season"; readonly itemId: number; readonly seasonId: number };

export interface KeptWatchedTitle {
  readonly key: string;
  readonly kind: "item" | "season";
  readonly itemId: number;
  readonly seasonId: number | null;
  readonly seasonNumber: number | null;
  readonly seasonLabel: string | null;
  readonly module: LibraryModule;
  readonly title: string;
  readonly year: number | null;
  readonly href: string;
  readonly keptAt: string;
}

interface KeptWatchedRow {
  readonly item_id: number;
  readonly season_id: number | null;
  readonly kept_at: string;
  readonly module: string;
  readonly title: string;
  readonly year: number | null;
  readonly season_number: number | null;
}

const ITEM_KEY_PATTERN = /^item:(?<itemId>[1-9]\d{0,15})$/u;
const SEASON_KEY_PATTERN = /^season:(?<itemId>[1-9]\d{0,15}):(?<seasonId>[1-9]\d{0,15})$/u;

export function seasonLabelFor(seasonNumber: number): string {
  return seasonNumber === 0 ? "Specials" : `Season ${String(seasonNumber)}`;
}

export function watchedEntryKey(target: WatchedTargetKey): string {
  return target.kind === "item"
    ? `item:${String(target.itemId)}`
    : `season:${String(target.itemId)}:${String(target.seasonId)}`;
}

export function parseWatchedEntryKey(raw: string | null | undefined): WatchedTargetKey | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  const itemMatch = ITEM_KEY_PATTERN.exec(trimmed);
  if (itemMatch?.groups?.itemId !== undefined) {
    const itemId = Number(itemMatch.groups.itemId);
    return Number.isSafeInteger(itemId) ? { kind: "item", itemId } : null;
  }
  const seasonMatch = SEASON_KEY_PATTERN.exec(trimmed);
  if (seasonMatch?.groups?.itemId !== undefined && seasonMatch.groups.seasonId !== undefined) {
    const itemId = Number(seasonMatch.groups.itemId);
    const seasonId = Number(seasonMatch.groups.seasonId);
    return Number.isSafeInteger(itemId) && Number.isSafeInteger(seasonId) ? { kind: "season", itemId, seasonId } : null;
  }
  return null;
}

function rowKey(itemId: number, seasonId: number | null): string {
  return seasonId === null
    ? watchedEntryKey({ kind: "item", itemId })
    : watchedEntryKey({ kind: "season", itemId, seasonId });
}

export function readKeptWatchedKeys(db: Readonly<Database>): ReadonlySet<string> {
  const rows = db
    .query<{ readonly item_id: number; readonly season_id: number | null }, []>(
      "SELECT item_id, season_id FROM kept_watched_titles",
    )
    .all();
  return new Set(rows.map(({ item_id: itemId, season_id: seasonId }) => rowKey(itemId, seasonId)));
}

function mapKeptRow(row: KeptWatchedRow, activeVideo: ReadonlySet<LibraryModule>): KeptWatchedTitle | null {
  if (!isLibraryModule(row.module) || !activeVideo.has(row.module)) {
    return null;
  }
  const baseHref = itemPath(row.module, row.item_id);
  const key = rowKey(row.item_id, row.season_id);
  if (row.season_id !== null) {
    if (row.season_number === null) {
      return null;
    }
    return {
      key,
      kind: "season",
      itemId: row.item_id,
      seasonId: row.season_id,
      seasonNumber: row.season_number,
      seasonLabel: seasonLabelFor(row.season_number),
      module: row.module,
      title: row.title,
      year: row.year,
      href: `${baseHref}?season=${String(row.season_id)}#season-${String(row.season_id)}`,
      keptAt: row.kept_at,
    };
  }
  return {
    key,
    kind: "item",
    itemId: row.item_id,
    seasonId: null,
    seasonNumber: null,
    seasonLabel: null,
    module: row.module,
    title: row.title,
    year: row.year,
    href: baseHref,
    keptAt: row.kept_at,
  };
}

export function listKeptWatched(
  db: Readonly<Database>,
  activeModules: readonly LibraryModule[],
): readonly KeptWatchedTitle[] {
  const activeVideo = new Set(activeModules.filter((module) => libraryFor(module).media === "video"));
  if (activeVideo.size === 0) {
    return [];
  }
  return db
    .query<KeptWatchedRow, []>(
      `SELECT k.item_id, k.season_id, k.kept_at, i.module, i.title, i.year, s.season_number
       FROM kept_watched_titles k
       JOIN items i ON i.id = k.item_id
       LEFT JOIN seasons s ON s.id = k.season_id
       ORDER BY k.kept_at DESC, i.title COLLATE NOCASE ASC, s.season_number ASC`,
    )
    .all()
    .flatMap((row) => mapKeptRow(row, activeVideo) ?? []);
}

export function keepWatchedEntry(
  db: Database,
  target: WatchedTargetKey,
  activeModules: readonly LibraryModule[],
): { readonly key: string; readonly label: string } | null {
  const activeVideo = new Set(activeModules.filter((module) => libraryFor(module).media === "video"));
  const item = db
    .query<{ readonly id: number; readonly module: string; readonly title: string }, [number]>(
      "SELECT id, module, title FROM items WHERE id = ?",
    )
    .get(target.itemId);
  if (item === null || !isLibraryModule(item.module) || !activeVideo.has(item.module)) {
    return null;
  }
  const byEpisode = libraryFor(item.module).wantedAs === "episodes";
  let label = item.title;
  let seasonId: number | null = null;
  if (target.kind === "season") {
    if (!byEpisode) {
      return null;
    }
    const season = db
      .query<{ readonly id: number; readonly season_number: number }, [number, number]>(
        "SELECT id, season_number FROM seasons WHERE id = ? AND series_id = ?",
      )
      .get(target.seasonId, item.id);
    if (season === null) {
      return null;
    }
    seasonId = season.id;
    label = `${item.title} — ${seasonLabelFor(season.season_number)}`;
  } else if (byEpisode) {
    return null;
  }
  const key = watchedEntryKey(target);
  db.prepare(
    `INSERT OR IGNORE INTO kept_watched_titles (item_id, season_id, kept_at)
     VALUES (?, ?, ?)`,
  ).run(item.id, seasonId, new Date().toISOString());
  return { key, label };
}

export function unkeepWatchedEntry(db: Database, key: string): { readonly key: string; readonly label: string } | null {
  const parsed = parseWatchedEntryKey(key);
  if (parsed === null) {
    return null;
  }
  const seasonId = parsed.kind === "season" ? parsed.seasonId : null;
  const canonicalKey = watchedEntryKey(parsed);
  return db.transaction((): { readonly key: string; readonly label: string } | null => {
    const row = db
      .query<{ readonly title: string; readonly season_number: number | null }, [number, number | null]>(
        `SELECT i.title, s.season_number
         FROM kept_watched_titles k
         JOIN items i ON i.id = k.item_id
         LEFT JOIN seasons s ON s.id = k.season_id
         WHERE k.item_id = ? AND k.season_id IS ?`,
      )
      .get(parsed.itemId, seasonId);
    if (row === null) {
      return null;
    }
    db.prepare("DELETE FROM kept_watched_titles WHERE item_id = ? AND season_id IS ?").run(parsed.itemId, seasonId);
    const label = row.season_number === null ? row.title : `${row.title} — ${seasonLabelFor(row.season_number)}`;
    return { key: canonicalKey, label };
  })();
}
