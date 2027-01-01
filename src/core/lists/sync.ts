import type { Database } from "bun:sqlite";
import { createLibraryRepository } from "../library/repository";
import { usualProfileId } from "../library/scan/add";
import type { Logger } from "../logging";
import type { MetadataProvider, TmdbListEntry, TmdbListResult } from "../metadata/types";
import type { JobDefinition } from "../modules";
import { createReleasesRepository } from "../releases/repository";
import type { RequestSources } from "../requests/types";
import type { SettingsService } from "../settings";
import {
  classifyEntry,
  fetchRemoteList,
  missingSourceKeyReason,
  readableListError,
  supportsTmdbLists,
} from "./preview";
import { createImportListRepository } from "./repository";
import type { TraktFetch } from "./trakt";
import type { ImportListRow } from "./types";

/** Maximum new titles added per UTC day across subsequent (post-first-run) list syncs. */
export const DAILY_ADD_LIMIT = 20;
export const LIST_SYNC_JOB = "lists.sync";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ListSyncDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly metadata: MetadataProvider;
  readonly sources: RequestSources;
  readonly traktFetch?: TraktFetch;
  readonly now?: () => Date;
}

export type ListSyncOutcome =
  | {
      readonly ok: true;
      readonly added: number;
      readonly skipped: number;
      readonly capped: number;
      readonly failed: number;
    }
  | { readonly ok: false; readonly reason: string };

function utcDayStartIso(now: Date): string {
  return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

function sameListTarget(left: ImportListRow, right: ImportListRow): boolean {
  return left.source === right.source && left.externalId === right.externalId && left.module === right.module;
}

function resolveTarget(
  db: Database,
  list: ImportListRow,
): { readonly rootFolderId: number; readonly qualityProfileId: number | null } | null {
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const folders = library.findRootFolders(list.module);
  const folder = folders.find(({ id }) => id === list.rootFolderId) ?? folders[0];
  if (folder === undefined) {
    return null;
  }
  const profile =
    list.qualityProfileId === null
      ? undefined
      : releases.listQualityProfilesByMediaType(list.module).find(({ id }) => id === list.qualityProfileId);
  return { rootFolderId: folder.id, qualityProfileId: profile?.id ?? usualProfileId(releases, list.module) };
}

function selectCandidates(
  deps: ListSyncDeps,
  list: ImportListRow,
  remote: TmdbListResult,
): { readonly candidates: readonly TmdbListEntry[]; readonly skipped: number; readonly capped: number } {
  const library = createLibraryRepository(deps.db);
  const addable = remote.entries.filter(
    (entry) => classifyEntry({ db: deps.db, library, list, entry }).state === "add",
  );
  const nonAddable = remote.entries.length - addable.length;
  const isFirstRun = list.lastSyncedAt === null;
  if (isFirstRun) {
    const allowed = new Set(list.previewedIds);
    const candidates = addable.filter((entry) => allowed.has(entry.id));
    return { candidates, skipped: nonAddable + (addable.length - candidates.length), capped: 0 };
  }
  const now = deps.now?.() ?? new Date();
  const usedToday = createImportListRepository(deps.db).countDailyAdditionsSince(utcDayStartIso(now));
  const remaining = Math.max(0, DAILY_ADD_LIMIT - usedToday);
  const candidates = addable.slice(0, remaining);
  return { candidates, skipped: nonAddable, capped: Math.max(0, addable.length - candidates.length) };
}

function liveListForSync(deps: ListSyncDeps, original: ImportListRow): ImportListRow | null {
  const current = createImportListRepository(deps.db).findById(original.id);
  if (
    current === null ||
    !current.enabled ||
    current.previewedAt === null ||
    !sameListTarget(original, current) ||
    !deps.sources.has(current.module)
  ) {
    return null;
  }
  return current;
}

async function addCandidate(
  deps: ListSyncDeps,
  options: {
    readonly original: ImportListRow;
    readonly entry: TmdbListEntry;
    readonly isFirstRun: boolean;
  },
): Promise<"added" | "skipped" | "failed" | "aborted"> {
  const { original, entry, isFirstRun } = options;
  const current = liveListForSync(deps, original);
  if (current === null) {
    return "aborted";
  }
  const target = resolveTarget(deps.db, current);
  const source = deps.sources.get(current.module);
  if (target === null || source === undefined) {
    return "aborted";
  }
  const library = createLibraryRepository(deps.db);
  if (classifyEntry({ db: deps.db, library, list: current, entry }).state !== "add") {
    return "skipped";
  }
  const canAdd = (): boolean => {
    const live = liveListForSync(deps, original);
    if (live === null || live.monitored !== current.monitored) {
      return false;
    }
    const liveTarget = resolveTarget(deps.db, live);
    if (
      liveTarget === null ||
      liveTarget.rootFolderId !== target.rootFolderId ||
      liveTarget.qualityProfileId !== target.qualityProfileId
    ) {
      return false;
    }
    return classifyEntry({ db: deps.db, library, list: live, entry }).state === "add";
  };
  try {
    const outcome = await source.add(entry.id, {
      ...target,
      monitored: current.monitored,
      skipIfExists: true,
      canAdd,
    });
    if (outcome.ok) {
      const repo = createImportListRepository(deps.db);
      const afterAdd = repo.findById(original.id);
      repo.recordAddition({
        listId: afterAdd !== null && sameListTarget(original, afterAdd) ? original.id : null,
        providerId: entry.id,
        isFirstRun,
        at: (deps.now?.() ?? new Date()).toISOString(),
      });
      return "added";
    }
    return liveListForSync(deps, original) === null ? "aborted" : "skipped";
  } catch (error) {
    deps.logger.warn("list title add failed", {
      listId: current.id,
      module: current.module,
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

async function loadSyncPlan(
  deps: ListSyncDeps,
  list: ImportListRow,
): Promise<{ readonly ok: true; readonly remote: TmdbListResult } | { readonly ok: false; readonly reason: string }> {
  if (!list.enabled) {
    return { ok: false, reason: "This list is turned off." };
  }
  if (list.previewedAt === null || list.previewedIds === null) {
    return { ok: false, reason: "Preview this list before syncing it." };
  }
  if (!supportsTmdbLists(list.module)) {
    return { ok: false, reason: "Lists only support movie and series libraries." };
  }
  if (!deps.sources.has(list.module)) {
    return { ok: false, reason: "Its library is turned off." };
  }
  const missingKey = missingSourceKeyReason(deps.settings, list);
  if (missingKey !== null) {
    return { ok: false, reason: missingKey };
  }
  if ((deps.settings.getSecret("metadata.tmdbApiKey") ?? "") === "") {
    return { ok: false, reason: "Add a TMDB API key under Settings → Metadata first." };
  }
  if (resolveTarget(deps.db, list) === null) {
    return { ok: false, reason: "Its library has no root folder yet." };
  }
  let remote: TmdbListResult;
  try {
    remote = await fetchRemoteList({
      settings: deps.settings,
      metadata: deps.metadata,
      list,
      traktFetch: deps.traktFetch,
    });
  } catch (error) {
    return { ok: false, reason: readableListError(error) };
  }
  if (remote.entries.length === 0) {
    return { ok: false, reason: "That list is empty. Nothing was changed." };
  }
  return { ok: true, remote };
}

const activeSyncs = new WeakMap<Database, Promise<unknown>>();

async function runSyncImportList(deps: ListSyncDeps, list: ImportListRow): Promise<ListSyncOutcome> {
  const plan = await loadSyncPlan(deps, list);
  if (!plan.ok) {
    return plan;
  }
  const currentAfterFetch = liveListForSync(deps, list);
  if (currentAfterFetch === null) {
    return { ok: false, reason: "This list changed while syncing." };
  }
  const isFirstRun = currentAfterFetch.lastSyncedAt === null;
  const { candidates, skipped, capped } = selectCandidates(deps, currentAfterFetch, plan.remote);
  let added = 0;
  let extraSkipped = 0;
  let failed = 0;
  let aborted = false;
  for (const entry of candidates) {
    // eslint-disable-next-line eslint/no-await-in-loop -- sequential adds stay gentle on TMDB rate limits
    const status = await addCandidate(deps, { original: currentAfterFetch, entry, isFirstRun });
    if (status === "aborted") {
      aborted = true;
      break;
    }
    if (status === "added") {
      added += 1;
    } else if (status === "skipped") {
      extraSkipped += 1;
    } else {
      failed += 1;
    }
  }
  const firstRunAllFailed = isFirstRun && candidates.length > 0 && added === 0 && failed > 0;
  if (!aborted && !firstRunAllFailed && liveListForSync(deps, currentAfterFetch) !== null) {
    createImportListRepository(deps.db).markSynced(list.id, (deps.now?.() ?? new Date()).toISOString());
  }
  deps.logger.info("import list synced", { listId: list.id, added, skipped: skipped + extraSkipped, capped, failed });
  return { ok: true, added, skipped: skipped + extraSkipped, capped, failed };
}

/** Syncs one enabled, previously previewed list; leaves library & `lastSyncedAt` untouched on empty/error responses. */
export async function syncImportList(deps: ListSyncDeps, list: ImportListRow): Promise<ListSyncOutcome> {
  if (activeSyncs.has(deps.db)) {
    return { ok: false, reason: "A list sync is already running." };
  }
  const run = runSyncImportList(deps, list);
  activeSyncs.set(deps.db, run);
  try {
    return await run;
  } finally {
    if (activeSyncs.get(deps.db) === run) {
      activeSyncs.delete(deps.db);
    }
  }
}

async function runAllEnabledLists(deps: ListSyncDeps): Promise<Record<string, number>> {
  const repo = createImportListRepository(deps.db);
  const listIds = repo
    .listAll()
    .filter((list) => list.enabled && list.previewedAt !== null && deps.sources.has(list.module))
    .map((list) => list.id);
  let listsChecked = 0;
  let added = 0;
  let skipped = 0;
  let capped = 0;
  let errors = 0;
  for (const listId of listIds) {
    const current = repo.findById(listId);
    if (current === null || !current.enabled || current.previewedAt === null || !deps.sources.has(current.module)) {
      continue;
    }
    listsChecked += 1;
    // eslint-disable-next-line eslint/no-await-in-loop -- runs lists sequentially to honor shared daily budget
    const outcome = await runSyncImportList(deps, current);
    if (outcome.ok) {
      added += outcome.added;
      skipped += outcome.skipped;
      capped += outcome.capped;
      errors += outcome.failed;
    } else {
      errors += 1;
      deps.logger.warn("import list sync skipped", { listId: current.id, reason: outcome.reason });
    }
  }
  return { listsChecked, added, skipped, capped, errors };
}

/** Runs every enabled, previewed list sequentially, waiting for any manual sync in progress. */
export async function syncAllEnabledLists(deps: ListSyncDeps): Promise<Record<string, number>> {
  let inflight = activeSyncs.get(deps.db);
  while (inflight !== undefined) {
    // eslint-disable-next-line eslint/no-await-in-loop -- wait for any running sync before taking the lock
    await inflight.catch(() => null);
    inflight = activeSyncs.get(deps.db);
  }
  const run = runAllEnabledLists(deps);
  activeSyncs.set(deps.db, run);
  try {
    return await run;
  } finally {
    if (activeSyncs.get(deps.db) === run) {
      activeSyncs.delete(deps.db);
    }
  }
}

export function createListSyncJob(options: { readonly sources: RequestSources }): JobDefinition {
  return {
    name: LIST_SYNC_JOB,
    label: "Sync lists",
    intervalMs: DAY_MS,
    handler: async (context): Promise<Record<string, unknown>> => {
      const result = await syncAllEnabledLists({
        db: context.db,
        settings: context.settings,
        logger: context.logger,
        metadata: context.metadata,
        sources: options.sources,
      });
      return result;
    },
  };
}
