import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { IN_FLIGHT_STATUSES, loadSeries } from "../releases/wanted";
import { seasonLabelFor } from "../watched/kept";
import { coveredDownloadEpisodes } from "./part-removal-history";
import { formatEpisodeLabel, planFinishedDownloads, planPartRemoval } from "./part-removal-plan";
import type {
  PartRemovalIntent,
  PartRemovalPlan,
  PartRemovalScope,
  PlannedDownload,
  PlanPartRemovalDeps,
} from "./part-removal-plan";
import { recycleDays } from "./recycle";
import type { ItemRow } from "./repository";

export interface BulkDeleteTarget {
  readonly itemId: number;
  readonly seasonId?: number;
}

export interface BulkPlannedItem {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly seasonId?: number;
  readonly seasonLabel?: string;
  readonly itemTitle: string;
  readonly year: number | null;
  readonly fileCount: number;
  readonly missingCount: number;
  readonly totalBytes: number;
  readonly unreadable: boolean;
  readonly plan: PartRemovalPlan | null;
}

export interface BulkDeleteFilesPlan {
  /** Single library when opened from a library page; null for mixed-library selections such as `/watched`. */
  readonly module: LibraryModule | null;
  readonly after: PartRemovalIntent;
  readonly deleteNow: boolean;
  readonly items: readonly BulkPlannedItem[];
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

export interface PlanBulkDeleteTargetsInput {
  readonly allowedModules: readonly LibraryModule[];
  readonly module?: LibraryModule | null;
  readonly targets: readonly BulkDeleteTarget[];
  readonly after?: PartRemovalIntent;
  readonly deleteNow?: boolean;
}

export interface BulkSnapshotTarget {
  readonly id: number;
  readonly seasonId?: number;
  readonly base: string;
}

export interface BulkFileSnapshot {
  readonly mode: "d" | "k";
  readonly items: readonly BulkSnapshotTarget[];
  readonly downloadsToRemove: readonly number[];
}

export interface ResolvedBulkTarget {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly scope: PartRemovalScope;
  readonly seasonLabel?: string;
}

export function baseOfSignature(signature: string): string {
  if (signature.startsWith("k:")) {
    return signature.slice(2);
  }
  if (signature.startsWith("d:")) {
    const secondColon = signature.indexOf(":", 2);
    return secondColon === -1 ? signature.slice(2) : signature.slice(2, secondColon);
  }
  return signature;
}

function targetKey(itemId: number, seasonId?: number): string {
  return `${String(itemId)}:${String(seasonId ?? 0)}`;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function parseSnapshotItems(raw: unknown): readonly BulkSnapshotTarget[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const seen = new Set<string>();
  const items: BulkSnapshotTarget[] = [];
  for (const entry of raw) {
    const id = fieldOf(entry, "id");
    const base = fieldOf(entry, "base");
    const rawSeason = fieldOf(entry, "seasonId");
    const validSeason = rawSeason === undefined || isPositiveInt(rawSeason);
    if (!isPositiveInt(id) || typeof base !== "string" || base === "" || !validSeason) {
      return null;
    }
    const key = targetKey(id, rawSeason);
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    items.push(rawSeason === undefined ? { id, base } : { id, seasonId: rawSeason, base });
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

export function resolveBulkTarget(
  deps: Pick<PlanPartRemovalDeps, "db" | "library">,
  target: BulkDeleteTarget,
  allowed: ReadonlySet<LibraryModule>,
): ResolvedBulkTarget | null {
  const item = deps.library.findItemById(target.itemId);
  if (item === null || !isLibraryModule(item.module) || !allowed.has(item.module)) {
    return null;
  }
  if (target.seasonId === undefined) {
    return { item, module: item.module, scope: { kind: "item" } };
  }
  if (libraryFor(item.module).wantedAs !== "episodes") {
    return null;
  }
  const season = deps.db
    .query<{ readonly id: number; readonly season_number: number }, [number, number]>(
      "SELECT id, season_number FROM seasons WHERE id = ? AND series_id = ?",
    )
    .get(target.seasonId, item.id);
  if (season === null) {
    return null;
  }
  return {
    item,
    module: item.module,
    scope: { kind: "season", seasonId: season.id },
    seasonLabel: seasonLabelFor(season.season_number),
  };
}

type PlannedItemWithPlan = BulkPlannedItem & { readonly plan: PartRemovalPlan };

function promoteMultiSeasonInFlight(
  deps: PlanPartRemovalDeps,
  items: readonly PlannedItemWithPlan[],
  running: { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] },
): void {
  const bySeries = Map.groupBy(items, ({ itemId }) => itemId);
  for (const [seriesId, group] of bySeries) {
    if (group.length < 2) {
      continue;
    }
    const unmonitored = new Set(group.flatMap(({ plan }) => plan.episodesToUnmonitor));
    if (unmonitored.size === 0) {
      continue;
    }
    const series = loadSeries(deps.library, seriesId);
    const episodesById = new Map(series.episodes.map((ep) => [ep.id, ep]));
    for (let index = running.keep.length - 1; index >= 0; index -= 1) {
      const candidate = running.keep[index];
      if (candidate === undefined) {
        continue;
      }
      const download = deps.downloads.findDownload(candidate.id);
      if (download === null || download.itemId !== seriesId) {
        continue;
      }
      const covered = coveredDownloadEpisodes(download, series);
      if (covered === null || covered.size === 0) {
        continue;
      }
      const keptIds = [...covered].filter((epId) => !unmonitored.has(epId));
      if (keptIds.length === 0) {
        running.keep.splice(index, 1);
        running.remove.push({
          ...candidate,
          action: "cancel",
          reason: "Running download only covers the episodes being removed.",
          heldItems: [],
        });
      } else {
        running.keep[index] = {
          ...candidate,
          heldItems: [formatEpisodeLabel(keptIds, episodesById, series.seasonNumbers)].filter((label) => label !== ""),
        };
      }
    }
  }
}

function mergeBatchDownloads(
  deps: PlanPartRemovalDeps,
  items: readonly PlannedItemWithPlan[],
  after: PartRemovalIntent,
): { readonly downloadsToRemove: readonly PlannedDownload[]; readonly downloadsToKeep: readonly PlannedDownload[] } {
  const batchFileIds = new Set(items.flatMap(({ plan }) => plan.files.map(({ id }) => id)));
  const sourceIds = items.flatMap(({ plan }) => plan.files.flatMap(({ sourceDownloadId }) => sourceDownloadId ?? []));
  const finished = planFinishedDownloads(deps, {
    sourceIds,
    removedFileIds: batchFileIds,
    describeHolder: (row) =>
      deps.db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(row.itemId)?.title ??
      row.relativePath,
  });
  const seenIds = new Set([...finished.remove, ...finished.keep].map(({ id }) => id));
  const running = { remove: [] as PlannedDownload[], keep: [] as PlannedDownload[] };

  if (after === "stop") {
    for (const { plan } of items) {
      for (const row of plan.downloadsToRemove) {
        if (row.action === "cancel" && !seenIds.has(row.id)) {
          seenIds.add(row.id);
          running.remove.push(row);
        }
      }
      for (const row of plan.downloadsToKeep) {
        if (IN_FLIGHT_STATUSES.has(row.status) && !seenIds.has(row.id)) {
          seenIds.add(row.id);
          running.keep.push(row);
        }
      }
    }
    promoteMultiSeasonInFlight(deps, items, running);
  }
  return {
    downloadsToRemove: [...finished.remove, ...running.remove],
    downloadsToKeep: [...finished.keep, ...running.keep],
  };
}

/** Plans file deletion across selected titles or seasons, treating torrents shared within the batch as removable. */
export function planBulkDeleteTargets(
  deps: PlanPartRemovalDeps,
  input: PlanBulkDeleteTargetsInput,
): BulkDeleteFilesPlan {
  const after: PartRemovalIntent = input.after ?? "stop";
  const deleteNow = after === "stop" || (input.deleteNow ?? false);
  const allowed = new Set(input.allowedModules);
  const seen = new Set<string>();
  const items: BulkPlannedItem[] = [];

  for (const target of input.targets) {
    const key = targetKey(target.itemId, target.seasonId);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const resolved = resolveBulkTarget(deps, target, allowed);
    if (resolved === null) {
      continue;
    }
    const { item, module, scope, seasonLabel } = resolved;
    const seasonMeta = target.seasonId === undefined ? {} : { seasonId: target.seasonId, seasonLabel };
    let plan: PartRemovalPlan | null;
    try {
      plan = planPartRemoval(deps, { module, itemId: item.id, scope, after, deleteNow });
    } catch {
      items.push({
        itemId: item.id,
        module,
        ...seasonMeta,
        itemTitle: item.title,
        year: item.year,
        fileCount: 0,
        missingCount: 0,
        totalBytes: 0,
        unreadable: true,
        plan: null,
      });
      continue;
    }
    if (plan !== null) {
      items.push({
        itemId: item.id,
        module,
        ...seasonMeta,
        itemTitle: item.title,
        year: item.year,
        fileCount: plan.files.length,
        missingCount: plan.files.filter((file) => !file.exists).length,
        totalBytes: plan.totalBytes,
        unreadable: false,
        plan,
      });
    }
  }

  const withFiles = items.filter((entry): entry is PlannedItemWithPlan => entry.plan !== null && entry.fileCount > 0);
  const { downloadsToRemove, downloadsToKeep } = mergeBatchDownloads(deps, withFiles, after);
  const mode: "d" | "k" = after === "replace" && !deleteNow ? "k" : "d";
  const snapshotData: BulkFileSnapshot = {
    mode,
    items: withFiles.map(({ itemId, seasonId, plan }) => ({
      id: itemId,
      ...(seasonId === undefined ? {} : { seasonId }),
      base: baseOfSignature(plan.signature),
    })),
    downloadsToRemove: mode === "k" ? [] : downloadsToRemove.map(({ id }) => id).toSorted((a, b) => a - b),
  };

  return {
    module: input.module ?? null,
    after,
    deleteNow,
    items,
    totalFiles: withFiles.reduce((sum, entry) => sum + entry.fileCount, 0),
    totalBytes: withFiles.reduce((sum, entry) => sum + entry.totalBytes, 0),
    downloadsToRemove,
    downloadsToKeep,
    recycleDays: recycleDays(deps.settings),
    snapshot: Buffer.from(JSON.stringify(snapshotData), "utf8").toString("base64url"),
  };
}

/** Plans file deletion across several selected whole titles of one library. */
export function planBulkDeleteFiles(deps: PlanPartRemovalDeps, input: PlanBulkDeleteFilesInput): BulkDeleteFilesPlan {
  return planBulkDeleteTargets(deps, {
    allowedModules: [input.module],
    module: input.module,
    targets: input.itemIds.map((itemId) => ({ itemId })),
    after: input.after,
    deleteNow: input.deleteNow,
  });
}
