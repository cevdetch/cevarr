import type { Database } from "bun:sqlite";
import type { DeletedDownloadOutcome, DownloadService } from "../downloads/service";
import type { DownloadRepository } from "../downloads/types";
import type { Logger } from "../logging";
import type { PublishEvent } from "../modules";
import { removeRows } from "../removed-rows";
import type { SettingsService } from "../settings";
import { unlinkIfThere } from "./folders";
import { planPartRemoval } from "./part-removal-plan";
import type { PartRemovalPlan, PlanPartRemovalInput } from "./part-removal-plan";
import { IN_FLIGHT_STATUSES } from "../releases/wanted";
import { openRecycle } from "./recycle";
import type { RecycleBatch } from "./recycle";
import type { LibraryRepository } from "./repository";
import { createVersionsRepository } from "./versions";

export interface ExecutePartRemovalDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: Pick<DownloadService, "deleteDownloads">;
  readonly settings: SettingsService;
  readonly logger?: Logger | undefined;
  readonly publish?: PublishEvent | undefined;
}

export type PartRemovalOutcome =
  | { readonly kind: "notFound" }
  | { readonly kind: "changed"; readonly plan: PartRemovalPlan }
  | { readonly kind: "busy"; readonly plan: PartRemovalPlan | null }
  | {
      readonly kind: "deleted";
      readonly plan: PartRemovalPlan;
      readonly recycledId: number | null;
      readonly leftoverTorrents: readonly string[];
    };

const removingItems = new Set<number>();

function takeFilesToRecycle(batch: RecycleBatch, files: readonly string[]): void {
  try {
    for (const file of files) {
      batch.take(file);
    }
  } catch (error) {
    batch.putBack();
    throw error;
  }
}

function collectLeftovers(outcomes: readonly DeletedDownloadOutcome[]): string[] {
  return outcomes
    .filter(({ outcome }) => outcome === "disabled" || outcome === "unreachable")
    .map(({ releaseTitle }) => releaseTitle);
}

function snapshotPriorMonitoring(
  db: Database,
  library: LibraryRepository,
  plan: PartRemovalPlan,
): {
  readonly priorEpisodes: Record<string, boolean>;
  readonly priorSeasons: Record<string, boolean>;
  readonly priorItemMonitor?: boolean;
  readonly priorVersions: Record<string, boolean>;
} {
  const episodeMap = new Map(library.findEpisodesBySeries(plan.itemId).map((ep) => [ep.id, ep.monitored]));
  const seasonMap = new Map(library.findSeasonsBySeries(plan.itemId).map((s) => [s.id, s.monitored]));
  const versionMap = new Map(
    createVersionsRepository(db)
      .ofItems([plan.itemId])
      .map((v) => [v.id, v.monitor]),
  );
  return {
    priorEpisodes: Object.fromEntries(plan.episodesToUnmonitor.map((id) => [String(id), episodeMap.get(id) ?? true])),
    priorSeasons: Object.fromEntries(plan.seasonsToUnmonitor.map((id) => [String(id), seasonMap.get(id) ?? true])),
    ...(plan.unmonitorItem ? { priorItemMonitor: library.findItemById(plan.itemId)?.monitor ?? true } : {}),
    priorVersions: Object.fromEntries(
      plan.versionsToUnmonitor.map(({ id }) => [String(id), versionMap.get(id) ?? true]),
    ),
  };
}

function applyRemovalRows(
  deps: ExecutePartRemovalDeps,
  plan: PartRemovalPlan,
  batch: RecycleBatch | null,
): number | null {
  const { db, library, downloads } = deps;
  const versions = createVersionsRepository(db);
  const keptInFlightIds = plan.downloadsToKeep
    .filter(({ status }) => IN_FLIGHT_STATUSES.has(status))
    .map(({ id }) => id);
  const { priorEpisodes, priorSeasons, priorItemMonitor, priorVersions } = snapshotPriorMonitoring(db, library, plan);
  let recycledId: number | null = null;

  db.transaction(() => {
    const removed = plan.files.map((file) => removeRows(db, "media_files", file.id)).filter((rows) => rows !== null);
    batch?.note(removed);
    recycledId = batch?.finish() ?? null;
    for (const epId of plan.episodesToUnmonitor) {
      library.updateEpisodeMonitor(epId, false);
    }
    for (const seasonId of plan.seasonsToUnmonitor) {
      library.updateSeasonMonitor(seasonId, false);
    }
    if (plan.unmonitorItem) {
      library.updateItemMonitor(plan.itemId, false);
    }
    for (const version of plan.versionsToUnmonitor) {
      versions.update(version.id, { monitor: false });
    }
    downloads.createHistory({
      itemId: plan.itemId,
      episodeId: plan.episodesToUnmonitor.length === 1 ? (plan.episodesToUnmonitor[0] ?? null) : null,
      eventType: "files_deleted",
      data: {
        files: plan.files.length,
        episodes: plan.episodesToUnmonitor,
        downloadIds: keptInFlightIds,
        recycledId,
        priorEpisodes,
        priorSeasons,
        ...(priorItemMonitor === undefined ? {} : { priorItemMonitor }),
        ...(plan.versionsToUnmonitor.length === 0 ? {} : { priorVersions }),
      },
    });
  })();
  return recycledId;
}

/**
 * Recomputes the removal plan and executes it only if it still matches what was shown.
 * Files move to the recycle folder before any torrent is removed (Rule 8).
 */
export async function executePartRemoval(
  deps: ExecutePartRemovalDeps,
  input: PlanPartRemovalInput,
  confirmedSignature: string,
): Promise<PartRemovalOutcome> {
  if (removingItems.has(input.itemId)) {
    return { kind: "busy", plan: planPartRemoval(deps, input) };
  }
  removingItems.add(input.itemId);
  try {
    const plan = planPartRemoval(deps, input);
    if (plan === null) {
      return { kind: "notFound" };
    }
    if (plan.files.length === 0 || plan.signature !== confirmedSignature) {
      return { kind: "changed", plan };
    }

    const filePaths = plan.files.map((file) => file.path);
    const toRemoveIds = plan.downloadsToRemove.map((row) => row.id);
    const batch = openRecycle(deps, {
      module: plan.module,
      itemId: plan.itemId,
      title: plan.itemTitle,
      reason: "deleted",
    });

    let outcomes: readonly DeletedDownloadOutcome[];
    let recycledId: number | null;
    if (batch === null) {
      // Recycle is off: remove torrents first so hardlinks don't vanish under a seeding client.
      outcomes = await deps.downloadsService.deleteDownloads(toRemoveIds, true);
      for (const file of filePaths) {
        unlinkIfThere(file);
      }
      recycledId = applyRemovalRows(deps, plan, null);
    } else {
      // Rule 8: recycle files first; if any move, torrent call, or DB write fails, put all back.
      takeFilesToRecycle(batch, filePaths);
      try {
        outcomes = await deps.downloadsService.deleteDownloads(toRemoveIds, true);
        recycledId = applyRemovalRows(deps, plan, batch);
      } catch (error) {
        batch.putBack();
        throw error;
      }
    }
    const leftoverTorrents = collectLeftovers(outcomes);
    const movedPaths = plan.files.filter((file) => file.exists).map((file) => file.path);
    if (movedPaths.length > 0) {
      deps.publish?.("media.deleted", { itemId: plan.itemId, paths: movedPaths });
    }
    return { kind: "deleted", plan, recycledId, leftoverTorrents };
  } finally {
    removingItems.delete(input.itemId);
  }
}
