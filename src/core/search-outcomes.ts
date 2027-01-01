import { commonReason } from "./releases/common-reason";
import type { Database } from "bun:sqlite";
import type { Release } from "./indexers/types";
import type { LibraryModule } from "./libraries";
import type { ModuleContext } from "./modules";
import { releaseGuid } from "./releases/grab-decision";
import type { GrabPlan } from "./releases/grab-decision";
import type { RankedRelease } from "./releases/types";
import type { GrabTarget } from "./releases/wanted";

/** The scheduled backlog search, or the Search and grab button. */
export type SearchSource = "backlog" | "search";

/** What the latest search for an item or an episode came to. */
export interface LastSearch {
  readonly searchedAt: string;
  readonly source: SearchSource;
  readonly found: number;
  readonly rejected: number;
  /** The most common reason a release was rejected for. */
  readonly reason: string | null;
  /** An accepted release was not handed to the download client. */
  readonly notTaken: boolean;
  readonly grabbedTitle: string | null;
  /** How long a release below the cutoff is held. */
  readonly delayMinutes: number | null;
  /** A search threw. */
  readonly failed: boolean;
  readonly failedIndexers: readonly string[];
}

export interface LastSearches {
  readonly item: LastSearch | null;
  readonly episodes: ReadonlyMap<number, LastSearch>;
}

export interface SearchRun {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly source: SearchSource;
  /** What was searched for. */
  readonly targets: readonly GrabTarget[];
  readonly found: readonly Release[];
  readonly grabbed: readonly { readonly episodeId: number | null; readonly title: string }[];
  readonly held: GrabPlan["held"];
  /** Accepted releases that the download client did not take. */
  readonly notTaken?: readonly { readonly episodeId: number | null }[];
  readonly failed: boolean;
  readonly failedIndexers: Iterable<string>;
  /** Not every episode was asked for, so finding nothing for one says nothing. */
  readonly truncated?: boolean;
  /** Only some episodes were searched for, so the outcome is not the item's. */
  readonly partial?: boolean;
}

/** Stored as the reason of a search whose accepted release was not handed over. */
const NOT_TAKEN = "download-client-did-not-take";

type RecordContext = Pick<ModuleContext, "db" | "logger" | "grabDecision" | "indexers">;

interface Tally {
  readonly found: number;
  readonly rejected: number;
  readonly reason: string | null;
  readonly delayMinutes: number | null;
}

function tally(ranked: readonly RankedRelease[], held: GrabPlan["held"], releases: readonly Release[]): Tally {
  const among = new Set(releases);
  const rejected = ranked.filter((entry) => !entry.accepted && among.has(entry.release));
  const delays = held.filter((entry) => among.has(entry.release)).map((entry) => entry.delayMinutes);
  return {
    found: releases.length,
    rejected: rejected.length,
    reason: commonReason(rejected.map(({ reason }) => reason)),
    delayMinutes: delays.length === 0 ? null : Math.max(...delays),
  };
}

/**
 * The releases of a search as the versions it was for see them: one that any of
 * them accepts counts as accepted.
 */
export function rankedFor(
  { grabDecision }: Pick<ModuleContext, "grabDecision">,
  { itemId, targets }: Pick<SearchRun, "itemId" | "targets">,
  found: readonly Release[],
): readonly RankedRelease[] {
  const versionIds = new Set(targets.map(({ versionId }) => versionId));
  const [first = [], ...others] = [...versionIds].map((versionId) => grabDecision.rank(itemId, found, { versionId }));
  const accepted = new Map(others.flat().flatMap((entry) => (entry.accepted ? [[entry.release, entry] as const] : [])));
  return first.map((entry) => (entry.accepted ? entry : (accepted.get(entry.release) ?? entry)));
}

function save(context: RecordContext, run: SearchRun): void {
  const { db } = context;
  const failedIndexers = [...run.failedIndexers];
  // Without an indexer to ask, nothing was searched.
  const searched =
    run.found.length > 0 || run.failed || failedIndexers.length > 0 || context.indexers.select(run.module).length > 0;
  if (!searched) {
    return;
  }
  // Several searches for one item find the same release more than once.
  const unique = [
    ...new Map(run.found.map((release) => [JSON.stringify([release.indexer, releaseGuid(release)]), release])).values(),
  ];
  const insert = db.query(
    `INSERT INTO search_outcomes (item_id, episode_id, searched_at, source, found, rejected,
       reason, grabbed_title, delay_minutes, failed, failed_indexers)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const remove = db.query("DELETE FROM search_outcomes WHERE item_id = ? AND episode_id IS ?");
  const searchedAt = new Date().toISOString();
  const rows: { episodeId: number | null; releases: readonly Release[] }[] =
    run.partial === true ? [] : [{ episodeId: null, releases: unique }];
  const byEpisode = context.grabDecision.releasesByEpisode(run.itemId, unique);
  for (const { episodeId } of run.targets) {
    if (episodeId === null) {
      continue;
    }
    const releases = byEpisode.get(episodeId) ?? [];
    if (releases.length > 0 || run.truncated !== true) {
      rows.push({ episodeId, releases });
    }
  }
  const ranked = rankedFor(context, run, unique);
  db.transaction((): void => {
    for (const { episodeId, releases } of rows) {
      const counts = tally(ranked, run.held, releases);
      const own = (entry: { readonly episodeId: number | null }): boolean =>
        episodeId === null || entry.episodeId === episodeId;
      const grabbed = run.grabbed.find((entry) => own(entry));
      const notTaken = grabbed === undefined && (run.notTaken ?? []).some((entry) => own(entry));
      remove.run(run.itemId, episodeId);
      insert.run(
        run.itemId,
        episodeId,
        searchedAt,
        run.source,
        counts.found,
        counts.rejected,
        notTaken ? NOT_TAKEN : counts.reason,
        grabbed?.title ?? null,
        counts.delayMinutes,
        run.failed ? 1 : 0,
        JSON.stringify(failedIndexers),
      );
    }
  })();
}

/** Keeps what a search came to. Never throws: a search goes on without it. */
export function recordSearch(context: RecordContext, run: SearchRun): void {
  try {
    save(context, run);
  } catch (error) {
    context.logger.error("search outcome not saved", {
      item: run.itemId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface Row {
  readonly episode_id: number | null;
  readonly searched_at: string;
  readonly source: SearchSource;
  readonly found: number;
  readonly rejected: number;
  readonly reason: string | null;
  readonly grabbed_title: string | null;
  readonly delay_minutes: number | null;
  readonly failed: number;
  readonly failed_indexers: string;
}

function names(stored: string): string[] {
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string") : [];
}

function lastSearch(row: Row): LastSearch {
  return {
    searchedAt: row.searched_at,
    source: row.source,
    found: row.found,
    rejected: row.rejected,
    reason: row.reason === NOT_TAKEN ? null : row.reason,
    notTaken: row.reason === NOT_TAKEN,
    grabbedTitle: row.grabbed_title,
    delayMinutes: row.delay_minutes,
    failed: row.failed === 1,
    failedIndexers: names(row.failed_indexers),
  };
}

function searchesOf(rows: readonly Row[]): LastSearches {
  let item: LastSearch | null = null;
  const episodes = new Map<number, LastSearch>();
  for (const row of rows) {
    if (row.episode_id === null) {
      item = lastSearch(row);
    } else {
      episodes.set(row.episode_id, lastSearch(row));
    }
  }
  return { item, episodes };
}

/** The latest searches of these items and their episodes, in one query. */
export function lastSearchesFor(db: Database, itemIds: readonly number[]): ReadonlyMap<number, LastSearches> {
  const rows = db
    .query<Row & { readonly item_id: number }, [string]>(
      "SELECT * FROM search_outcomes WHERE item_id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(itemIds));
  return new Map(itemIds.map((itemId) => [itemId, searchesOf(rows.filter((row) => row.item_id === itemId))]));
}

/** The latest searches of an item and of its episodes. */
export function lastSearches(db: Database, itemId: number): LastSearches {
  const rows = db.query<Row, [number]>("SELECT * FROM search_outcomes WHERE item_id = ?").all(itemId);
  return searchesOf(rows);
}

const DAILY_SEARCH_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAILY_SEARCH_RETENTION_MS = 48 * 60 * 60 * 1000;

export interface DailySearchUsageEntry {
  readonly module: LibraryModule;
  readonly itemId: number;
  readonly grabs: number;
}

/** Records searched titles and grabs against the 24-hour automatic search budget and prunes old rows. */
export function recordDailySearchUsage(
  db: Database,
  entries: readonly DailySearchUsageEntry[],
  now = Date.now(),
): void {
  if (entries.length === 0) {
    return;
  }
  const searchedAt = new Date(now).toISOString();
  const pruneBefore = new Date(now - DAILY_SEARCH_RETENTION_MS).toISOString();
  const insert = db.query("INSERT INTO daily_search_usage (module, item_id, grabs, searched_at) VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    db.query("DELETE FROM daily_search_usage WHERE searched_at < ?").run(pruneBefore);
    for (const entry of entries) {
      insert.run(entry.module, entry.itemId, entry.grabs, searchedAt);
    }
  })();
}

/** Counts titles searched and releases grabbed for a module over the last 24 hours. */
export function recentDailySearchUsage(
  db: Database,
  module: LibraryModule,
  now = Date.now(),
): { readonly items: number; readonly grabs: number } {
  const since = new Date(now - DAILY_SEARCH_WINDOW_MS).toISOString();
  const row = db
    .query<{ items: number; grabs: number }, [string, string]>(
      `SELECT COUNT(*) AS items, COALESCE(SUM(grabs), 0) AS grabs
       FROM daily_search_usage
       WHERE module = ? AND searched_at >= ?`,
    )
    .get(module, since);
  return { items: row?.items ?? 0, grabs: row?.grabs ?? 0 };
}
