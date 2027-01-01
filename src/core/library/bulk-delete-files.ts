import type { Database } from "bun:sqlite";
import { BACKLOG_GRAB_LIMIT, BACKLOG_ITEM_LIMIT } from "../job-handlers";
import type { LibraryModule } from "../libraries";
import { IN_FLIGHT_STATUSES } from "../releases/wanted";
import { pressesFor, searchSelected } from "../search-and-grab";
import type { SearchAndGrabDeps } from "../search-and-grab";
import { executePartRemoval } from "./part-removal";
import type { ExecutePartRemovalDeps } from "./part-removal";
import type { ReplacementScope } from "./part-removal-history";
import { planPartRemoval } from "./part-removal-plan";
import type { PartRemovalIntent, PartRemovalPlan, PlannedDownload, PlanPartRemovalDeps } from "./part-removal-plan";
import { clearRecycledBatchGroup, recycleDays, RecycleError } from "./recycle";
import type { ItemRow } from "./repository";

const DAILY_SEARCH_WINDOW_MS = 24 * 60 * 60 * 1000;

export type BulkFileDeleteDeps = SearchAndGrabDeps & Pick<ExecutePartRemovalDeps, "publish">;

export interface DailySearchBudget {
  readonly items: number;
  readonly grabs: number;
}

/**
 * How many titles and grabs remain in today's automatic-search budget for this module.
 * Counts distinct items searched and distinct (item, release) grabs in the last 24 hours so
 * repeated clicks share the daily limit and multi-episode packs count once.
 */
export function remainingDailySearchBudget(db: Database, module: LibraryModule, now = Date.now()): DailySearchBudget {
  const since = new Date(now - DAILY_SEARCH_WINDOW_MS).toISOString();
  const row = db
    .query<{ items: number; grabs: number }, [string, string]>(
      `SELECT
         COUNT(DISTINCT s.item_id) AS items,
         COUNT(DISTINCT CASE
           WHEN s.grabbed_title IS NOT NULL THEN s.item_id || char(0) || s.grabbed_title
         END) AS grabs
       FROM search_outcomes s
       JOIN items i ON i.id = s.item_id
       WHERE i.module = ? AND s.searched_at >= ?`,
    )
    .get(module, since);
  return {
    items: Math.max(0, BACKLOG_ITEM_LIMIT - (row?.items ?? 0)),
    grabs: Math.max(0, BACKLOG_GRAB_LIMIT - (row?.grabs ?? 0)),
  };
}

export interface BulkPlannedItem {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly year: number | null;
  readonly fileCount: number;
  readonly missingCount: number;
  readonly totalBytes: number;
  readonly plan: PartRemovalPlan;
}

export interface BulkDeleteFilesPlan {
  readonly module: LibraryModule;
  readonly after: PartRemovalIntent;
  readonly deleteNow: boolean;
  readonly items: readonly BulkPlannedItem[];
  readonly itemsWithFiles: number;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly downloadsToRemove: readonly PlannedDownload[];
  readonly downloadsToKeep: readonly PlannedDownload[];
  readonly recycleDays: number;
  readonly snapshot: string;
}

export interface PlanBulkDeleteFilesInput {
  readonly module: LibraryModule;
  readonly itemIds: readonly number[];
  readonly after?: PartRemovalIntent;
  readonly deleteNow?: boolean;
}

export interface BulkFileSnapshot {
  readonly mode: "d" | "k";
  readonly items: readonly { readonly id: number; readonly base: string }[];
  readonly downloadsToRemove: readonly number[];
}

/** Extracts the item/file/monitoring base hash from a single-item part-removal signature. */
function baseOfSignature(signature: string): string {
  if (signature.startsWith("k:")) {
    return signature.slice(2);
  }
  if (signature.startsWith("d:")) {
    const secondColon = signature.indexOf(":", 2);
    return secondColon === -1 ? signature.slice(2) : signature.slice(2, secondColon);
  }
  return signature;
}

function encodeBulkFileSnapshot(snapshot: BulkFileSnapshot): string {
  return Buffer.from(JSON.stringify(snapshot), "utf8").toString("base64url");
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function parseSnapshotItems(raw: unknown): readonly { readonly id: number; readonly base: string }[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const seen = new Set<number>();
  const items: { id: number; base: string }[] = [];
  const entries: readonly unknown[] = raw;
  for (const entry of entries) {
    const id = fieldOf(entry, "id");
    const base = fieldOf(entry, "base");
    if (!isPositiveInt(id) || typeof base !== "string" || base === "" || seen.has(id)) {
      return null;
    }
    seen.add(id);
    items.push({ id, base });
  }
  return items;
}

/** Parses and validates a posted bulk-file snapshot; returns null instead of throwing on bad data. */
export function parseBulkFileSnapshot(raw: string | null): BulkFileSnapshot | null {
  if (raw === null || raw === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const mode = fieldOf(parsed, "mode");
    const rawItems = fieldOf(parsed, "items");
    const rawDownloads = fieldOf(parsed, "downloadsToRemove");
    if (mode !== "d" && mode !== "k") {
      return null;
    }
    const items = parseSnapshotItems(rawItems);
    if (items === null || !Array.isArray(rawDownloads) || !rawDownloads.every((id) => isPositiveInt(id))) {
      return null;
    }
    return { mode, items, downloadsToRemove: rawDownloads };
  } catch {
    return null;
  }
}

function planBatchFinishedDownloads(
  deps: PlanPartRemovalDeps,
  items: readonly BulkPlannedItem[],
): { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] } {
  const { db, downloads } = deps;
  const batchFileIds = new Set(items.flatMap(({ plan }) => plan.files.map(({ id }) => id)));
  const sourceIds = [
    ...new Set(items.flatMap(({ plan }) => plan.files.flatMap(({ sourceDownloadId }) => sourceDownloadId ?? []))),
  ];
  const remove: PlannedDownload[] = [];
  const keep: PlannedDownload[] = [];

  for (const downloadId of sourceIds) {
    const download = downloads.findDownload(downloadId);
    if (download === null || download.status === "deleted") {
      continue;
    }
    const client = downloads.findDownloadClient(download.downloadClientId);
    const clientName = client?.name ?? "Download client";
    const clientEnabled = client?.enabled ?? false;
    const holders = db
      .query<{ id: number; itemId: number; relativePath: string }, [number]>(
        "SELECT id, item_id AS itemId, relative_path AS relativePath FROM media_files WHERE source_download_id = ?",
      )
      .all(downloadId)
      .filter((row) => !batchFileIds.has(row.id));

    if (holders.length === 0) {
      remove.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "remove",
        reason: "No kept library files came from this torrent.",
        heldItems: [],
        clientName,
        clientEnabled,
      });
    } else {
      const heldItems = [
        ...new Set(
          holders.map(
            (row) =>
              db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(row.itemId)?.title ??
              row.relativePath,
          ),
        ),
      ].toSorted();
      keep.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "keep",
        reason: "Disk space is not free until this torrent goes.",
        heldItems,
        clientName,
        clientEnabled,
      });
    }
  }
  return { remove, keep };
}

function mergeBatchDownloads(
  deps: PlanPartRemovalDeps,
  items: readonly BulkPlannedItem[],
  after: PartRemovalIntent,
): { readonly downloadsToRemove: readonly PlannedDownload[]; readonly downloadsToKeep: readonly PlannedDownload[] } {
  const finished = planBatchFinishedDownloads(deps, items);
  const seenIds = new Set([...finished.remove, ...finished.keep].map(({ id }) => id));
  const runningRemove: PlannedDownload[] = [];
  const runningKeep: PlannedDownload[] = [];

  if (after === "stop") {
    for (const { plan } of items) {
      for (const row of plan.downloadsToRemove) {
        if (row.action === "cancel" && !seenIds.has(row.id)) {
          seenIds.add(row.id);
          runningRemove.push(row);
        }
      }
      for (const row of plan.downloadsToKeep) {
        if (IN_FLIGHT_STATUSES.has(row.status) && !seenIds.has(row.id)) {
          seenIds.add(row.id);
          runningKeep.push(row);
        }
      }
    }
  }
  return {
    downloadsToRemove: [...finished.remove, ...runningRemove],
    downloadsToKeep: [...finished.keep, ...runningKeep],
  };
}

/** Plans file deletion across several selected titles, treating torrents shared within the batch as removable. */
export function planBulkDeleteFiles(deps: PlanPartRemovalDeps, input: PlanBulkDeleteFilesInput): BulkDeleteFilesPlan {
  const after: PartRemovalIntent = input.after ?? "stop";
  const deleteNow = after === "stop" || (input.deleteNow ?? false);
  const items: BulkPlannedItem[] = [];

  for (const itemId of new Set(input.itemIds)) {
    const item = deps.library.findItemById(itemId);
    if (item === null || item.module !== input.module) {
      continue;
    }
    const plan = planPartRemoval(deps, { module: input.module, itemId, scope: { kind: "item" }, after, deleteNow });
    if (plan !== null) {
      items.push({
        itemId: item.id,
        itemTitle: item.title,
        year: item.year,
        fileCount: plan.files.length,
        missingCount: plan.files.filter((file) => !file.exists).length,
        totalBytes: plan.totalBytes,
        plan,
      });
    }
  }

  const withFiles = items.filter(({ fileCount }) => fileCount > 0);
  const { downloadsToRemove, downloadsToKeep } = mergeBatchDownloads(deps, withFiles, after);
  const mode: "d" | "k" = after === "replace" && !deleteNow ? "k" : "d";
  const snapshot = encodeBulkFileSnapshot({
    mode,
    items: withFiles.map(({ itemId, plan }) => ({ id: itemId, base: baseOfSignature(plan.signature) })),
    downloadsToRemove: mode === "k" ? [] : downloadsToRemove.map(({ id }) => id).toSorted((a, b) => a - b),
  });

  return {
    module: input.module,
    after,
    deleteNow,
    items,
    itemsWithFiles: withFiles.length,
    totalFiles: withFiles.reduce((sum, entry) => sum + entry.fileCount, 0),
    totalBytes: withFiles.reduce((sum, entry) => sum + entry.totalBytes, 0),
    downloadsToRemove,
    downloadsToKeep,
    recycleDays: recycleDays(deps.settings),
    snapshot,
  };
}

export interface BulkDeleteFilesFailure {
  readonly itemId: number;
  readonly title: string;
  readonly kind: "changed" | "busy" | "blockFailed" | "error";
  readonly reason: string;
}

export interface BulkDeleteFilesSearchSummary {
  readonly requested: number;
  readonly searched: number;
  readonly grabbedTitles: readonly string[];
  readonly waitingForRegular: number;
  readonly problemMessage: string | null;
  readonly action?: { readonly href: string; readonly label: string };
}

export interface BulkDeleteFilesOutcome {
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

interface ReplacementTarget {
  readonly item: ItemRow;
  readonly scopes: readonly ReplacementScope[];
}

interface ExecutionState {
  readonly deleted: { itemId: number; title: string; files: number; recycledId: number | null }[];
  readonly replaced: { itemId: number; title: string }[];
  readonly failed: BulkDeleteFilesFailure[];
  readonly leftoverTorrents: Set<string>;
  readonly replacementTargets: ReplacementTarget[];
}

const FAILURE_REASON: Readonly<Record<"changed" | "busy" | "blockFailed", string>> = {
  changed: "what would be deleted changed since this page was loaded.",
  busy: "another removal for this title is already running.",
  blockFailed: "the current release could not be blocked.",
};

function recordReplacementTarget(deps: BulkFileDeleteDeps, plan: PartRemovalPlan, state: ExecutionState): void {
  if (plan.after !== "replace" || plan.replacementScopes.length === 0) {
    return;
  }
  const item = deps.library.findItemById(plan.itemId);
  if (item !== null) {
    state.replacementTargets.push({ item, scopes: plan.replacementScopes });
  }
}

async function processOneItem(
  deps: BulkFileDeleteDeps,
  entry: { readonly id: number; readonly base: string },
  options: {
    readonly module: LibraryModule;
    readonly after: PartRemovalIntent;
    readonly deleteNow: boolean;
    readonly targetMode: "d" | "k";
    readonly approvedDownloadIds: ReadonlySet<number>;
    readonly batchGroup: string | null;
    readonly state: ExecutionState;
  },
): Promise<void> {
  const { module, after, deleteNow, targetMode, approvedDownloadIds, batchGroup, state } = options;
  const livePlan = planPartRemoval(deps, { module, itemId: entry.id, scope: { kind: "item" }, after, deleteNow });
  if (livePlan === null) {
    return;
  }
  const unapproved = targetMode === "d" && livePlan.downloadsToRemove.some(({ id }) => !approvedDownloadIds.has(id));
  if (livePlan.files.length === 0 || baseOfSignature(livePlan.signature) !== entry.base || unapproved) {
    state.failed.push({ itemId: entry.id, title: livePlan.itemTitle, kind: "changed", reason: FAILURE_REASON.changed });
    return;
  }
  try {
    const outcome = await executePartRemoval(
      { ...deps, recycleBatchGroup: batchGroup },
      { module, itemId: entry.id, scope: { kind: "item" }, after, deleteNow },
      livePlan.signature,
    );
    if (outcome.kind === "notFound") {
      return;
    }
    if (outcome.kind === "deleted") {
      state.deleted.push({
        itemId: entry.id,
        title: outcome.plan.itemTitle,
        files: outcome.plan.files.length,
        recycledId: outcome.recycledId,
      });
      for (const title of outcome.leftoverTorrents) {
        state.leftoverTorrents.add(title);
      }
      recordReplacementTarget(deps, outcome.plan, state);
      return;
    }
    if (outcome.kind === "replaced") {
      state.replaced.push({ itemId: entry.id, title: outcome.plan.itemTitle });
      recordReplacementTarget(deps, outcome.plan, state);
      return;
    }
    state.failed.push({
      itemId: entry.id,
      title: outcome.plan?.itemTitle ?? livePlan.itemTitle,
      kind: outcome.kind,
      reason: FAILURE_REASON[outcome.kind],
    });
  } catch (error) {
    deps.logger.warn("bulk delete files failed for title", { module, itemId: entry.id, error });
    state.failed.push({
      itemId: entry.id,
      title: livePlan.itemTitle,
      kind: "error",
      reason: error instanceof RecycleError ? error.message : "A file could not be deleted.",
    });
  }
}

async function runReplacementSearches(
  deps: BulkFileDeleteDeps,
  module: LibraryModule,
  targets: readonly ReplacementTarget[],
): Promise<BulkDeleteFilesSearchSummary | null> {
  const presses = targets.flatMap(({ item, scopes }) => pressesFor({ module, item }, scopes));
  if (presses.length === 0) {
    return null;
  }
  const remaining = remainingDailySearchBudget(deps.db, module);
  if (remaining.items === 0 || remaining.grabs === 0) {
    return {
      requested: targets.length,
      searched: 0,
      grabbedTitles: [],
      waitingForRegular: targets.length,
      problemMessage: null,
    };
  }
  try {
    const result = await searchSelected(deps, presses, {
      keptSelected: false,
      limits: { items: remaining.items, queries: Number.MAX_SAFE_INTEGER, grabs: remaining.grabs },
    });
    const limitedIds = new Set(result.limited.map(({ item }) => item.id));
    return {
      requested: targets.length,
      searched: Math.min(targets.length, result.searchedCount),
      grabbedTitles: result.grabbedTitles,
      waitingForRegular: limitedIds.size,
      problemMessage: result.problemMessage,
      ...(result.action === undefined ? {} : { action: result.action }),
    };
  } catch (error) {
    deps.logger.error("bulk replacement search failed", { module, error });
    return {
      requested: targets.length,
      searched: 0,
      grabbedTitles: [],
      waitingForRegular: 0,
      problemMessage: "Search failed. The replacement requests stay open for the regular searches.",
    };
  }
}

/**
 * Deletes (or schedules replacement of) files across several titles using the same single-title
 * removal module. One title that fails stays as it was and is reported while the others go on.
 */
export async function executeBulkDeleteFiles(
  deps: BulkFileDeleteDeps,
  input: ExecuteBulkDeleteFilesInput,
): Promise<BulkDeleteFilesOutcome> {
  const { module, after, snapshot } = input;
  const deleteNow = after === "stop" || input.deleteNow;
  const targetMode: "d" | "k" = after === "replace" && !deleteNow ? "k" : "d";
  if (snapshot === null || (snapshot.mode === "k" && targetMode === "d")) {
    return {
      modeConflict: true,
      deleted: [],
      replaced: [],
      failed: [],
      leftoverTorrents: [],
      recycledGroup: null,
      singleRecycledId: null,
      search: null,
    };
  }

  const batchGroup = targetMode === "d" ? crypto.randomUUID() : null;
  const approvedDownloadIds = new Set(snapshot.downloadsToRemove);
  const state: ExecutionState = {
    deleted: [],
    replaced: [],
    failed: [],
    leftoverTorrents: new Set(),
    replacementTargets: [],
  };
  for (const entry of snapshot.items) {
    // eslint-disable-next-line eslint/no-await-in-loop -- one title at a time spares the disk and keeps shared-torrent state accurate
    await processOneItem(deps, entry, { module, after, deleteNow, targetMode, approvedDownloadIds, batchGroup, state });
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

  const search = after === "replace" ? await runReplacementSearches(deps, module, state.replacementTargets) : null;
  return {
    modeConflict: false,
    deleted: state.deleted,
    replaced: state.replaced,
    failed: state.failed,
    leftoverTorrents: [...state.leftoverTorrents],
    recycledGroup,
    singleRecycledId,
    search,
  };
}
