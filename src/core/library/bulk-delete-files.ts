import type { Database } from "bun:sqlite";
import { BACKLOG_GRAB_LIMIT, BACKLOG_ITEM_LIMIT } from "../job-handlers";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { IN_FLIGHT_STATUSES, loadSeries } from "../releases/wanted";
import { pressesFor, searchSelected } from "../search-and-grab";
import type { SearchAndGrabDeps } from "../search-and-grab";
import { recentDailySearchUsage, recordDailySearchUsage } from "../search-outcomes";
import { baseOfSignature, resolveBulkTarget } from "./bulk-delete-plan";
import type { BulkFileSnapshot, BulkSnapshotTarget } from "./bulk-delete-plan";
import { executePartRemoval } from "./part-removal";
import type { ExecutePartRemovalDeps, PartRemovalOutcome } from "./part-removal";
import { coveredDownloadEpisodes } from "./part-removal-history";
import type { ReplacementScope } from "./part-removal-history";
import { planPartRemoval } from "./part-removal-plan";
import type { PartRemovalIntent, PartRemovalPlan } from "./part-removal-plan";
import { clearRecycledBatchGroup, RecycleError } from "./recycle";
import type { ItemRow } from "./repository";
import { createVersionsRepository } from "./versions";

export { parseBulkFileSnapshot, planBulkDeleteFiles, planBulkDeleteTargets } from "./bulk-delete-plan";
export type { BulkDeleteFilesPlan, BulkDeleteTarget, BulkFileSnapshot, BulkPlannedItem } from "./bulk-delete-plan";

export type BulkFileDeleteDeps = SearchAndGrabDeps & Pick<ExecutePartRemovalDeps, "publish">;

export interface DailySearchBudget {
  readonly items: number;
  readonly grabs: number;
}

/** How many titles and grabs remain in today's automatic-search budget for this module. */
export function remainingDailySearchBudget(db: Database, module: LibraryModule, now = Date.now()): DailySearchBudget {
  const used = recentDailySearchUsage(db, module, now);
  return {
    items: Math.max(0, BACKLOG_ITEM_LIMIT - used.items),
    grabs: Math.max(0, BACKLOG_GRAB_LIMIT - used.grabs),
  };
}

export interface BulkDeleteFilesFailure {
  readonly itemId: number;
  readonly title: string;
  readonly kind: "changed" | "busy" | "blockFailed" | "error";
  readonly reason: string;
}

export interface BulkDeleteFilesSearchSummary {
  readonly searched: number;
  readonly grabbedTitles: readonly string[];
  readonly waitingForRegular: number;
  readonly problemMessage: string | null;
  readonly action?: { readonly href: string; readonly label: string };
}

export interface BulkDeleteFilesOutcome {
  readonly busy: boolean;
  readonly modeConflict: boolean;
  readonly deleted: readonly {
    readonly itemId: number;
    readonly title: string;
    readonly files: number;
    readonly recycledId: number | null;
  }[];
  readonly replaced: readonly { readonly itemId: number; readonly title: string }[];
  readonly failed: readonly BulkDeleteFilesFailure[];
  readonly leftoverTorrents: readonly string[];
  readonly recycledGroup: string | null;
  readonly singleRecycledId: number | null;
  readonly search: BulkDeleteFilesSearchSummary | null;
}

export interface ExecuteBulkDeleteFilesInput {
  readonly module: LibraryModule;
  readonly after: PartRemovalIntent;
  readonly deleteNow: boolean;
  readonly snapshot: BulkFileSnapshot | null;
}

export interface ExecuteBulkDeleteTargetsInput {
  readonly allowedModules: readonly LibraryModule[];
  readonly after: PartRemovalIntent;
  readonly deleteNow: boolean;
  readonly snapshot: BulkFileSnapshot | null;
}

interface ReplacementTarget {
  readonly module: LibraryModule;
  readonly item: ItemRow;
  readonly scopes: readonly ReplacementScope[];
}

interface ExecutionState {
  readonly deleted: { itemId: number; title: string; files: number; recycledId: number | null }[];
  readonly replaced: { itemId: number; title: string }[];
  readonly failed: BulkDeleteFilesFailure[];
  readonly leftoverTorrents: Set<string>;
  readonly replacementTargets: ReplacementTarget[];
  readonly unmonitoredBySeries: Map<number, Set<number>>;
  readonly attemptedDownloads: Set<number>;
  readonly batchEnabledItems: Set<number>;
  readonly batchEnabledVersions: Set<number>;
}

const FAILURE_REASON: Readonly<Record<"changed" | "busy" | "blockFailed", string>> = {
  changed: "what would be deleted changed since this page was loaded.",
  busy: "another removal for this title is already running.",
  blockFailed: "the current release could not be blocked.",
};

/** Databases with a bulk file deletion currently running. */
const bulkDeleting = new WeakSet<Database>();

function emptyOutcome(flags: { readonly busy: boolean; readonly modeConflict: boolean }): BulkDeleteFilesOutcome {
  return {
    ...flags,
    deleted: [],
    replaced: [],
    failed: [],
    leftoverTorrents: [],
    recycledGroup: null,
    singleRecycledId: null,
    search: null,
  };
}

function recordReplacementTarget(deps: BulkFileDeleteDeps, plan: PartRemovalPlan, state: ExecutionState): void {
  if (plan.after !== "replace" || plan.replacementScopes.length === 0) {
    return;
  }
  const item = deps.library.findItemById(plan.itemId);
  if (item !== null) {
    state.replacementTargets.push({ module: plan.module, item, scopes: plan.replacementScopes });
  }
}

function labelForTarget(title: string, seasonLabel?: string): string {
  return seasonLabel === undefined ? title : `${title} — ${seasonLabel}`;
}

function recordBatchEnabledMonitoring(plan: PartRemovalPlan, state: ExecutionState): void {
  if (plan.after !== "replace") {
    return;
  }
  if (plan.monitorItem) {
    state.batchEnabledItems.add(plan.itemId);
  }
  for (const version of plan.versionsToMonitor) {
    state.batchEnabledVersions.add(version.id);
  }
}

function recordPartOutcome(
  deps: BulkFileDeleteDeps,
  state: ExecutionState,
  result: { readonly itemId: number; readonly displayTitle: string; readonly outcome: PartRemovalOutcome },
): void {
  const { itemId, displayTitle, outcome } = result;
  if (outcome.kind === "notFound") {
    return;
  }
  if (outcome.kind === "deleted") {
    state.deleted.push({
      itemId,
      title: displayTitle,
      files: outcome.plan.files.length,
      recycledId: outcome.recycledId,
    });
    for (const title of outcome.leftoverTorrents) {
      state.leftoverTorrents.add(title);
    }
    for (const { id } of outcome.plan.downloadsToRemove) {
      state.attemptedDownloads.add(id);
    }
    if (outcome.plan.episodesToUnmonitor.length > 0) {
      const existing = state.unmonitoredBySeries.get(itemId) ?? new Set<number>();
      for (const epId of outcome.plan.episodesToUnmonitor) {
        existing.add(epId);
      }
      state.unmonitoredBySeries.set(itemId, existing);
    }
    recordBatchEnabledMonitoring(outcome.plan, state);
    recordReplacementTarget(deps, outcome.plan, state);
    return;
  }
  if (outcome.kind === "replaced") {
    state.replaced.push({ itemId, title: displayTitle });
    recordBatchEnabledMonitoring(outcome.plan, state);
    recordReplacementTarget(deps, outcome.plan, state);
    return;
  }
  state.failed.push({
    itemId,
    title: displayTitle,
    kind: outcome.kind,
    reason: FAILURE_REASON[outcome.kind],
  });
}

function signatureMatchesEntry(
  deps: BulkFileDeleteDeps,
  options: {
    readonly livePlan: PartRemovalPlan;
    readonly entry: BulkSnapshotTarget;
    readonly item: ItemRow;
    readonly state: ExecutionState;
  },
): boolean {
  const { livePlan, entry, item, state } = options;
  const itemEnabledInBatch = state.batchEnabledItems.has(item.id);
  const versions = state.batchEnabledVersions.size === 0 ? [] : createVersionsRepository(deps.db).ofItems([item.id]);
  const batchVersions = versions.filter(({ id }) => state.batchEnabledVersions.has(id));
  if (!itemEnabledInBatch && batchVersions.length === 0) {
    return baseOfSignature(livePlan.signature) === entry.base;
  }
  if ((itemEnabledInBatch && !item.monitor) || batchVersions.some(({ monitor }) => !monitor)) {
    return false;
  }
  const versionOverrides = new Map(batchVersions.map(({ id }) => [id, false]));
  const checkPlan = planPartRemoval(deps, {
    module: livePlan.module,
    itemId: item.id,
    scope: livePlan.scope,
    after: livePlan.after,
    deleteNow: livePlan.deleteNow,
    signatureMonitorOverride: {
      ...(itemEnabledInBatch ? { item: false } : {}),
      ...(versionOverrides.size > 0 ? { versions: versionOverrides } : {}),
    },
  });
  return checkPlan !== null && baseOfSignature(checkPlan.signature) === entry.base;
}

async function processOneTarget(
  deps: BulkFileDeleteDeps,
  entry: BulkSnapshotTarget,
  options: {
    readonly allowed: ReadonlySet<LibraryModule>;
    readonly after: PartRemovalIntent;
    readonly deleteNow: boolean;
    readonly targetMode: "d" | "k";
    readonly approvedDownloadIds: ReadonlySet<number>;
    readonly batchGroup: string | null;
    readonly state: ExecutionState;
  },
): Promise<void> {
  const { allowed, after, deleteNow, targetMode, approvedDownloadIds, batchGroup, state } = options;
  const resolved = resolveBulkTarget(deps, { itemId: entry.id, seasonId: entry.seasonId }, allowed);
  if (resolved === null) {
    return;
  }
  const { item, module, scope, seasonLabel } = resolved;
  const displayTitle = labelForTarget(item.title, seasonLabel);
  try {
    const livePlan = planPartRemoval(deps, { module, itemId: item.id, scope, after, deleteNow });
    if (livePlan === null) {
      return;
    }
    const unapproved = targetMode === "d" && livePlan.downloadsToRemove.some(({ id }) => !approvedDownloadIds.has(id));
    if (livePlan.files.length === 0 || !signatureMatchesEntry(deps, { livePlan, entry, item, state }) || unapproved) {
      state.failed.push({ itemId: item.id, title: displayTitle, kind: "changed", reason: FAILURE_REASON.changed });
      return;
    }
    const outcome = await executePartRemoval(
      { ...deps, recycleBatchGroup: batchGroup },
      { module, itemId: item.id, scope, after, deleteNow },
      livePlan.signature,
    );
    recordPartOutcome(deps, state, { itemId: item.id, displayTitle, outcome });
  } catch (error) {
    deps.logger.warn("bulk delete files failed for title", { module, itemId: item.id, error });
    state.failed.push({
      itemId: item.id,
      title: displayTitle,
      kind: "error",
      reason: error instanceof RecycleError ? error.message : "A file could not be deleted.",
    });
  }
}

async function runReplacementSearchesForModule(
  deps: BulkFileDeleteDeps,
  module: LibraryModule,
  targets: readonly ReplacementTarget[],
): Promise<BulkDeleteFilesSearchSummary | null> {
  const presses = targets.flatMap(({ item, scopes }) => pressesFor({ module, item }, scopes));
  if (presses.length === 0) {
    return null;
  }
  const uniqueItems = new Set(targets.map(({ item }) => item.id)).size;
  const remaining = remainingDailySearchBudget(deps.db, module);
  if (remaining.items === 0 || remaining.grabs === 0) {
    return { searched: 0, grabbedTitles: [], waitingForRegular: uniqueItems, problemMessage: null };
  }
  try {
    const result = await searchSelected(deps, presses, {
      keptSelected: false,
      limits: { items: remaining.items, queries: Number.MAX_SAFE_INTEGER, grabs: remaining.grabs },
    });
    recordDailySearchUsage(
      deps.db,
      result.searchedItems.map(({ itemId, grabs }) => ({ module, itemId, grabs })),
    );
    const limitedIds = new Set(result.limited.map(({ item }) => item.id));
    return {
      searched: Math.min(uniqueItems, result.searchedItems.length),
      grabbedTitles: result.grabbedTitles,
      waitingForRegular: limitedIds.size,
      problemMessage: result.problemMessage,
      ...(result.action === undefined ? {} : { action: result.action }),
    };
  } catch (error) {
    deps.logger.error("bulk replacement search failed", { module, error });
    return {
      searched: 0,
      grabbedTitles: [],
      waitingForRegular: 0,
      problemMessage: "Search failed. The replacement requests stay open for the regular searches.",
    };
  }
}

async function runReplacementSearches(
  deps: BulkFileDeleteDeps,
  targets: readonly ReplacementTarget[],
): Promise<BulkDeleteFilesSearchSummary | null> {
  if (targets.length === 0) {
    return null;
  }
  const grouped = Map.groupBy(targets, ({ module }) => module);
  let searched = 0;
  let waitingForRegular = 0;
  const grabbedTitles: string[] = [];
  let problemMessage: string | null = null;
  let action: BulkDeleteFilesSearchSummary["action"];
  let anySummary = false;

  for (const [module, moduleTargets] of grouped) {
    // eslint-disable-next-line eslint/no-await-in-loop -- search one module at a time to stay friendly to indexers
    const part = await runReplacementSearchesForModule(deps, module, moduleTargets);
    if (part === null) {
      continue;
    }
    anySummary = true;
    searched += part.searched;
    waitingForRegular += part.waitingForRegular;
    grabbedTitles.push(...part.grabbedTitles);
    problemMessage ??= part.problemMessage;
    action ??= part.action;
  }
  return anySummary
    ? { searched, grabbedTitles, waitingForRegular, problemMessage, ...(action === undefined ? {} : { action }) }
    : null;
}

function isCoveredByBatch(
  deps: Pick<BulkFileDeleteDeps, "library">,
  download: {
    readonly itemId: number | null;
    readonly episodeId: number | null;
    readonly releaseTitle: string;
    readonly versionId: number | null;
  },
  unmonitoredBySeries: ReadonlyMap<number, ReadonlySet<number>>,
): boolean {
  if (download.itemId === null) {
    return false;
  }
  const unmonitored = unmonitoredBySeries.get(download.itemId);
  const item = unmonitored === undefined || unmonitored.size === 0 ? null : deps.library.findItemById(download.itemId);
  if (item === null || !isLibraryModule(item.module) || libraryFor(item.module).wantedAs !== "episodes") {
    return false;
  }
  const covered = coveredDownloadEpisodes(download, loadSeries(deps.library, download.itemId));
  return covered !== null && covered.size > 0 && [...covered].every((epId) => unmonitored?.has(epId) === true);
}

async function cancelPromotedInFlight(
  deps: BulkFileDeleteDeps,
  approvedDownloadIds: readonly number[],
  state: ExecutionState,
): Promise<void> {
  if (approvedDownloadIds.length === 0 || state.unmonitoredBySeries.size === 0) {
    return;
  }
  const toCancel = [...new Set(approvedDownloadIds)].flatMap((downloadId) => {
    if (state.attemptedDownloads.has(downloadId)) {
      return [];
    }
    const download = deps.downloads.findDownload(downloadId);
    const matches =
      download !== null &&
      IN_FLIGHT_STATUSES.has(download.status) &&
      isCoveredByBatch(deps, download, state.unmonitoredBySeries);
    return matches ? [{ id: download.id, releaseTitle: download.releaseTitle }] : [];
  });
  if (toCancel.length === 0) {
    return;
  }
  try {
    const outcomes = await deps.downloadsService.deleteDownloads(
      toCancel.map(({ id }) => id),
      true,
    );
    for (const { outcome, releaseTitle } of outcomes) {
      if (outcome === "disabled" || outcome === "unreachable") {
        state.leftoverTorrents.add(releaseTitle);
      }
    }
  } catch (error) {
    deps.logger.warn("failed to cancel promoted multi-season downloads", { error });
    for (const { releaseTitle } of toCancel) {
      state.leftoverTorrents.add(releaseTitle);
    }
  }
}

/**
 * Deletes (or schedules replacement of) files across selected titles or seasons using the single-title
 * removal module. One target that fails stays as it was and is reported while the others go on.
 */
export async function executeBulkDeleteTargets(
  deps: BulkFileDeleteDeps,
  input: ExecuteBulkDeleteTargetsInput,
): Promise<BulkDeleteFilesOutcome> {
  const { after, snapshot } = input;
  const deleteNow = after === "stop" || input.deleteNow;
  const targetMode: "d" | "k" = after === "replace" && !deleteNow ? "k" : "d";
  if (bulkDeleting.has(deps.db)) {
    return emptyOutcome({ busy: true, modeConflict: false });
  }
  if (snapshot === null || (snapshot.mode === "k" && targetMode === "d")) {
    return emptyOutcome({ busy: false, modeConflict: true });
  }

  bulkDeleting.add(deps.db);
  try {
    const batchGroup = targetMode === "d" ? crypto.randomUUID() : null;
    const approvedDownloadIds = new Set(snapshot.downloadsToRemove);
    const allowed = new Set(input.allowedModules);
    const state: ExecutionState = {
      deleted: [],
      replaced: [],
      failed: [],
      leftoverTorrents: new Set(),
      replacementTargets: [],
      unmonitoredBySeries: new Map(),
      attemptedDownloads: new Set(),
      batchEnabledItems: new Set(),
      batchEnabledVersions: new Set(),
    };
    for (const entry of snapshot.items) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one target at a time spares the disk and keeps shared-torrent state accurate
      await processOneTarget(deps, entry, {
        allowed,
        after,
        deleteNow,
        targetMode,
        approvedDownloadIds,
        batchGroup,
        state,
      });
    }
    if (after === "stop") {
      await cancelPromotedInFlight(deps, snapshot.downloadsToRemove, state);
    }

    const recycledIds = state.deleted.flatMap(({ recycledId }) => recycledId ?? []);
    const [onlyRecycledId] = recycledIds;
    let recycledGroup: string | null = null;
    let singleRecycledId: number | null = null;
    if (recycledIds.length === 1 && onlyRecycledId !== undefined) {
      clearRecycledBatchGroup(deps.db, onlyRecycledId);
      singleRecycledId = onlyRecycledId;
    } else if (recycledIds.length >= 2) {
      recycledGroup = batchGroup;
    }

    const search = after === "replace" ? await runReplacementSearches(deps, state.replacementTargets) : null;
    return {
      busy: false,
      modeConflict: false,
      deleted: state.deleted,
      replaced: state.replaced,
      failed: state.failed,
      leftoverTorrents: [...state.leftoverTorrents],
      recycledGroup,
      singleRecycledId,
      search,
    };
  } finally {
    bulkDeleting.delete(deps.db);
  }
}

/** Deletes (or schedules replacement of) files across selected whole titles of one library. */
export async function executeBulkDeleteFiles(
  deps: BulkFileDeleteDeps,
  input: ExecuteBulkDeleteFilesInput,
): Promise<BulkDeleteFilesOutcome> {
  const outcome = await executeBulkDeleteTargets(deps, {
    allowedModules: [input.module],
    after: input.after,
    deleteNow: input.deleteNow,
    snapshot: input.snapshot,
  });
  return outcome;
}
