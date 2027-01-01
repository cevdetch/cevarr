import type { Database } from "bun:sqlite";
import type { DeletedDownloadOutcome, DownloadService } from "../downloads/service";
import type { DownloadRepository } from "../downloads/types";
import type { Logger } from "../logging";
import type { PublishEvent } from "../modules";
import { removeRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import type { SettingsService } from "../settings";
import { unlinkIfThere } from "./folders";
import type { CreatedBlockEntry, CreatedReplacementEntry } from "./part-removal-history";
import { planPartRemoval } from "./part-removal-plan";
import type { PartRemovalPlan, PlannedFile, PlanPartRemovalInput } from "./part-removal-plan";
import { BLOCKED_ON_REPLACE, recordBlockEvent } from "../releases/block-events";
import { createReplacementRequestsRepository } from "../releases/replacement-requests";
import { createReleasesRepository } from "../releases/repository";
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
  /** Shared group key when deleting files of several titles together so they can be put back together. */
  readonly recycleBatchGroup?: string | null | undefined;
}

export type PartRemovalOutcome =
  | { readonly kind: "notFound" }
  | { readonly kind: "changed"; readonly plan: PartRemovalPlan }
  | { readonly kind: "busy"; readonly plan: PartRemovalPlan | null }
  | { readonly kind: "blockFailed"; readonly plan: PartRemovalPlan }
  | {
      readonly kind: "replaced";
      readonly plan: PartRemovalPlan;
      readonly blocklistIds: readonly number[];
      readonly replacementRequestIds: readonly number[];
    }
  | {
      readonly kind: "deleted";
      readonly plan: PartRemovalPlan;
      readonly recycledId: number | null;
      readonly leftoverTorrents: readonly string[];
      readonly blocklistIds: readonly number[];
      readonly replacementRequestIds: readonly number[];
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
  const changedEpisodes = plan.after === "stop" ? plan.episodesToUnmonitor : plan.episodesToMonitor;
  const changedSeasons = plan.after === "stop" ? plan.seasonsToUnmonitor : [];
  const changedVersions = (plan.after === "stop" ? plan.versionsToUnmonitor : plan.versionsToMonitor).map(
    ({ id }) => id,
  );
  const recordItem = plan.after === "stop" ? plan.unmonitorItem : plan.monitorItem;
  return {
    priorEpisodes: Object.fromEntries(changedEpisodes.map((id) => [String(id), episodeMap.get(id) ?? true])),
    priorSeasons: Object.fromEntries(changedSeasons.map((id) => [String(id), seasonMap.get(id) ?? true])),
    ...(recordItem ? { priorItemMonitor: library.findItemById(plan.itemId)?.monitor ?? true } : {}),
    priorVersions: Object.fromEntries(changedVersions.map((id) => [String(id), versionMap.get(id) ?? true])),
  };
}

/** Inserts blocklist entries for replacement before any file/torrent change (Rule 21). */
function blockBeforeDelete(deps: ExecutePartRemovalDeps, plan: PartRemovalPlan): CreatedBlockEntry[] {
  if (plan.releasesToBlock.length === 0) {
    return [];
  }
  const { db } = deps;
  const releases = createReleasesRepository(db);
  const created: CreatedBlockEntry[] = [];
  db.transaction(() => {
    for (const target of plan.releasesToBlock) {
      if (releases.isBlocklistCovered(target.releaseTitle, target.infoHash)) {
        continue;
      }
      const createdAt = new Date().toISOString();
      const id = releases.addToBlocklist({
        itemId: target.itemId,
        releaseTitle: target.releaseTitle,
        indexerId: target.indexerId,
        infoHash: target.infoHash,
        reason: BLOCKED_ON_REPLACE,
        createdAt,
      });
      created.push({ id, releaseTitle: target.releaseTitle, createdAt });
    }
  })();
  return created;
}

function rollbackBlocks(db: Database, createdBlocks: readonly CreatedBlockEntry[]): void {
  const releases = createReleasesRepository(db);
  for (const { id } of createdBlocks) {
    releases.removeFromBlocklist(id);
  }
}

function applyMonitoringUpdates(db: Database, library: LibraryRepository, plan: PartRemovalPlan): void {
  const versions = createVersionsRepository(db);
  if (plan.after === "stop") {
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
    return;
  }
  if (plan.monitorItem) {
    library.updateItemMonitor(plan.itemId, true);
  }
  for (const epId of plan.episodesToMonitor) {
    library.updateEpisodeMonitor(epId, true);
  }
  for (const version of plan.versionsToMonitor) {
    versions.update(version.id, { monitor: true });
  }
}

function recordBlockedEvents(
  deps: Pick<ExecutePartRemovalDeps, "downloads" | "library">,
  plan: PartRemovalPlan,
  createdBlocks: readonly CreatedBlockEntry[],
): void {
  const { downloads, library } = deps;
  const [onlyFile] = plan.files;
  const episodeId =
    plan.files.length === 1 && onlyFile?.episodeIds.length === 1 ? (onlyFile.episodeIds[0] ?? null) : null;
  for (const { releaseTitle } of createdBlocks) {
    recordBlockEvent({ downloads, library }, "release_blocked", {
      itemId: plan.itemId,
      episodeId,
      releaseTitle,
      reason: BLOCKED_ON_REPLACE,
    });
  }
}

function fileIdentity(file: {
  readonly id: number;
  readonly path: string;
  readonly importedAt: string;
  readonly sourceDownloadId: number | null;
}): string {
  return `${String(file.id)}\0${file.path}\0${file.importedAt}\0${String(file.sourceDownloadId)}`;
}

function isUnchangedFileRow(db: Database, file: PlannedFile): boolean {
  const current = db
    .query<{ path: string; imported_at: string; source_download_id: number | null }, [number]>(
      "SELECT path, imported_at, source_download_id FROM media_files WHERE id = ?",
    )
    .get(file.id);
  return (
    current !== null &&
    current.path === file.path &&
    current.imported_at === file.importedAt &&
    current.source_download_id === file.sourceDownloadId
  );
}

function scopeKey(episodeId: number | null, versionId: number | null): string {
  return `${String(episodeId)}:${String(versionId)}`;
}

function newerCoveredScopes(db: Database, plan: PartRemovalPlan): ReadonlySet<string> {
  if (plan.replacementScopes.length === 0) {
    return new Set();
  }
  const planned = new Set(plan.availableFiles.map((file) => fileIdentity(file)));
  const rows = db
    .query<
      {
        id: number;
        path: string;
        imported_at: string;
        source_download_id: number | null;
        version_id: number | null;
        episode_id: number | null;
      },
      [number]
    >(
      `SELECT m.id, m.path, m.imported_at, m.source_download_id, m.version_id, e.episode_id
       FROM media_files m
       LEFT JOIN episode_files e ON e.media_file_id = m.id
       WHERE m.item_id = ?`,
    )
    .all(plan.itemId);
  const covered = new Set<string>();
  for (const row of rows) {
    const identity = fileIdentity({
      id: row.id,
      path: row.path,
      importedAt: row.imported_at,
      sourceDownloadId: row.source_download_id,
    });
    if (planned.has(identity)) {
      continue;
    }
    covered.add(scopeKey(null, row.version_id));
    if (row.episode_id !== null) {
      covered.add(scopeKey(row.episode_id, row.version_id));
    }
  }
  return covered;
}

function rollbackRecycleBatch(db: Database, files: readonly PlannedFile[], batch: RecycleBatch): void {
  for (const file of files) {
    if (!isUnchangedFileRow(db, file)) {
      batch.discard(file.path);
    }
  }
  batch.putBack();
}

function removePlannedFileRows(
  db: Database,
  files: readonly PlannedFile[],
  batch: RecycleBatch | null,
): { readonly removedRows: readonly RemovedRows[]; readonly removedFiles: readonly PlannedFile[] } {
  const removedRows: RemovedRows[] = [];
  const removedFiles: PlannedFile[] = [];
  for (const file of files) {
    if (isUnchangedFileRow(db, file)) {
      const rows = removeRows(db, "media_files", file.id);
      if (rows !== null) {
        removedRows.push(rows);
        removedFiles.push(file);
      }
    } else {
      batch?.discard(file.path);
    }
  }
  return { removedRows, removedFiles };
}

function clearStoppedReplacementRequests(
  db: Database,
  plan: PartRemovalPlan,
  removedFiles: readonly PlannedFile[],
): void {
  if (plan.after !== "stop") {
    return;
  }
  if (plan.unmonitorItem) {
    db.query("DELETE FROM replacement_requests WHERE item_id = ?").run(plan.itemId);
    return;
  }
  const deletePair = db.query(
    "DELETE FROM replacement_requests WHERE item_id = ? AND episode_id = ? AND version_id IS ?",
  );
  for (const file of removedFiles) {
    for (const episodeId of file.episodeIds) {
      deletePair.run(plan.itemId, episodeId, file.versionId);
    }
  }
  const deleteEpisode = db.query("DELETE FROM replacement_requests WHERE item_id = ? AND episode_id = ?");
  for (const episodeId of plan.episodesToUnmonitor) {
    deleteEpisode.run(plan.itemId, episodeId);
  }
}

function createOpenReplacementRequests(db: Database, plan: PartRemovalPlan): readonly CreatedReplacementEntry[] {
  const replacements = createReplacementRequestsRepository(db);
  const covered = newerCoveredScopes(db, plan);
  const created: CreatedReplacementEntry[] = [];
  for (const scope of plan.replacementScopes) {
    if (covered.has(scopeKey(scope.episodeId, scope.versionId))) {
      continue;
    }
    const createdAt = new Date().toISOString();
    const id = replacements.add({
      itemId: plan.itemId,
      episodeId: scope.episodeId,
      versionId: scope.versionId,
      createdAt,
    });
    if (id !== null) {
      created.push({ id, episodeId: scope.episodeId, versionId: scope.versionId, createdAt });
    }
  }
  return created;
}

function applyKeepFilesReplacement(
  deps: ExecutePartRemovalDeps,
  plan: PartRemovalPlan,
  createdBlocks: readonly CreatedBlockEntry[],
): number[] {
  const { db, library } = deps;
  const replacements = createReplacementRequestsRepository(db);
  const replacementRequestIds: number[] = [];
  db.transaction(() => {
    applyMonitoringUpdates(db, library, plan);
    for (const scope of plan.replacementScopes) {
      const id = replacements.add({ itemId: plan.itemId, episodeId: scope.episodeId, versionId: scope.versionId });
      if (id !== null) {
        replacementRequestIds.push(id);
      }
    }
    recordBlockedEvents(deps, plan, createdBlocks);
  })();
  return replacementRequestIds;
}

function applyRemovalRows(
  deps: ExecutePartRemovalDeps,
  plan: PartRemovalPlan,
  state: { readonly batch: RecycleBatch | null; readonly createdBlocks: readonly CreatedBlockEntry[] },
): { readonly recycledId: number | null; readonly replacementRequestIds: readonly number[] } {
  const { db, library, downloads } = deps;
  const keptInFlightIds = plan.downloadsToKeep
    .filter(({ status }) => IN_FLIGHT_STATUSES.has(status))
    .map(({ id }) => id);
  const { priorEpisodes, priorSeasons, priorItemMonitor, priorVersions } = snapshotPriorMonitoring(db, library, plan);
  const recordedEpisodes = plan.after === "stop" ? plan.episodesToUnmonitor : [];
  let recycledId: number | null = null;
  let createdRequests: readonly CreatedReplacementEntry[] = [];

  db.transaction(() => {
    const { removedRows, removedFiles } = removePlannedFileRows(db, plan.files, state.batch);
    state.batch?.note(removedRows);
    recycledId = state.batch?.finish() ?? null;
    applyMonitoringUpdates(db, library, plan);
    clearStoppedReplacementRequests(db, plan, removedFiles);
    createdRequests = createOpenReplacementRequests(db, plan);
    recordBlockedEvents(deps, plan, state.createdBlocks);
    downloads.createHistory({
      itemId: plan.itemId,
      episodeId: recordedEpisodes.length === 1 ? (recordedEpisodes[0] ?? null) : null,
      eventType: "files_deleted",
      data: {
        files: removedRows.length,
        episodes: recordedEpisodes,
        downloadIds: keptInFlightIds,
        recycledId,
        priorEpisodes,
        priorSeasons,
        ...(priorItemMonitor === undefined ? {} : { priorItemMonitor }),
        ...(Object.keys(priorVersions).length === 0 ? {} : { priorVersions }),
        ...(state.createdBlocks.length === 0 ? {} : { createdBlocks: state.createdBlocks }),
        ...(createdRequests.length === 0 ? {} : { createdRequests }),
      },
    });
  })();
  return { recycledId, replacementRequestIds: createdRequests.map(({ id }) => id) };
}

async function deleteAndRecord(
  deps: ExecutePartRemovalDeps,
  plan: PartRemovalPlan,
  createdBlocks: readonly CreatedBlockEntry[],
): Promise<PartRemovalOutcome> {
  const filePaths = plan.files.map((file) => file.path);
  const toRemoveIds = plan.downloadsToRemove.map((row) => row.id);
  let outcomes: readonly DeletedDownloadOutcome[];
  let applied: { readonly recycledId: number | null; readonly replacementRequestIds: readonly number[] };
  try {
    const batch = openRecycle(deps, {
      module: plan.module,
      itemId: plan.itemId,
      title: plan.itemTitle,
      reason: "deleted",
      batchGroup: deps.recycleBatchGroup ?? null,
    });
    if (batch === null) {
      // Recycle is off: remove torrents first so hardlinks don't vanish under a seeding client.
      outcomes = await deps.downloadsService.deleteDownloads(toRemoveIds, true);
      for (const file of plan.files.filter((entry) => isUnchangedFileRow(deps.db, entry))) {
        unlinkIfThere(file.path);
      }
      applied = applyRemovalRows(deps, plan, { batch: null, createdBlocks });
    } else {
      // Rule 8: recycle files first; if any move, torrent call, or DB write fails, put all back.
      takeFilesToRecycle(batch, filePaths);
      try {
        outcomes = await deps.downloadsService.deleteDownloads(toRemoveIds, true);
        applied = applyRemovalRows(deps, plan, { batch, createdBlocks });
      } catch (error) {
        rollbackRecycleBatch(deps.db, plan.files, batch);
        throw error;
      }
    }
  } catch (error) {
    rollbackBlocks(deps.db, createdBlocks);
    throw error;
  }
  const leftoverTorrents = collectLeftovers(outcomes);
  const ownedPaths = new Set(
    deps.db
      .query<{ path: string }, [number]>("SELECT path FROM media_files WHERE item_id = ?")
      .all(plan.itemId)
      .map(({ path }) => path),
  );
  const movedPaths = plan.files.filter((file) => file.exists && !ownedPaths.has(file.path)).map((file) => file.path);
  if (movedPaths.length > 0) {
    deps.publish?.("media.deleted", { itemId: plan.itemId, paths: movedPaths });
  }
  return {
    kind: "deleted",
    plan,
    recycledId: applied.recycledId,
    leftoverTorrents,
    blocklistIds: createdBlocks.map(({ id }) => id),
    replacementRequestIds: applied.replacementRequestIds,
  };
}

function signatureMatches(confirmedSignature: string, plan: PartRemovalPlan): boolean {
  if (plan.signature === confirmedSignature) {
    return true;
  }
  // Confirming a keep-files swap (k:<base>) from a delete page (d:<base>:<torrents>) needs no extra round-trip.
  return (
    plan.after === "replace" &&
    !plan.deleteNow &&
    plan.signature.startsWith("k:") &&
    confirmedSignature.startsWith(`d:${plan.signature.slice(2)}:`)
  );
}

/**
 * Recomputes the removal plan and executes it only if it still matches what was shown.
 * When asking for another release, blocks are persisted before any file move (Rule 21).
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
    if (plan.files.length === 0 || !signatureMatches(confirmedSignature, plan)) {
      return { kind: "changed", plan };
    }

    let createdBlocks: CreatedBlockEntry[];
    try {
      createdBlocks = blockBeforeDelete(deps, plan);
    } catch (error) {
      deps.logger?.warn("could not block release before removal", { itemId: plan.itemId, error });
      return { kind: "blockFailed", plan };
    }
    if (plan.after === "replace" && !plan.deleteNow) {
      try {
        const replacementRequestIds = applyKeepFilesReplacement(deps, plan, createdBlocks);
        return {
          kind: "replaced",
          plan,
          blocklistIds: createdBlocks.map(({ id }) => id),
          replacementRequestIds,
        };
      } catch (error) {
        rollbackBlocks(deps.db, createdBlocks);
        throw error;
      }
    }
    return await deleteAndRecord(deps, plan, createdBlocks);
  } finally {
    removingItems.delete(input.itemId);
  }
}
