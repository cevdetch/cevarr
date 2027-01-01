import type { Database } from "bun:sqlite";
import path from "node:path";
import { createDownloadRepository } from "../downloads/repository";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { removeExclusionForItemId } from "../lists/exclusions";
import { reopenReportsForRestoredItem } from "../requests/reports";
import type { PublishEvent } from "../modules";
import { recordBlockEvent } from "../releases/block-events";
import { createReplacementRequestsRepository } from "../releases/replacement-requests";
import { createReleasesRepository } from "../releases/repository";
import { isConstraintError, removedValues, removeRows, restoreRows, unpackRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import { isThere, MoveRefusedError, renameAll } from "./move-files";
import { parseFilesDeletedData } from "./part-removal-history";
import { clearRecycledBatchGroup, openRecycle, RecycleError, tidyBatch } from "./recycle";
import type { RecycleBatch, RecycleDeps, RecycleReason } from "./recycle";
import { createLibraryRepository } from "./repository";
import { RECYCLE_FOLDER } from "./scan/files";
import { createVersionsRepository } from "./versions";

/** Putting files back from the recycle folder, with the rows that went with them. */

interface Batch {
  readonly id: number;
  readonly module: string;
  readonly itemId: number | null;
  readonly title: string;
  readonly reason: RecycleReason;
  readonly folder: string;
  readonly removedRows: string;
}

interface WaitingFile {
  readonly path: string;
  readonly recycledPath: string;
}

export interface RestoredBatch {
  readonly module: LibraryModule;
  readonly itemId: number;
  readonly title: string;
  readonly reason: RecycleReason;
  /** True when files were removed while keeping the title in the library. */
  readonly partOnly: boolean;
  readonly files: number;
  /** The releases the files came from that made way, now blocked. */
  readonly blocked: readonly string[];
}

export interface RestoredGroup {
  readonly module: LibraryModule | null;
  readonly restored: readonly RestoredBatch[];
  readonly failed: readonly { readonly id: number; readonly title: string; readonly reason: string }[];
}

const BLOCKED_ON_RESTORE = "Blocked when the earlier file was put back";

function refuse(message: string): never {
  throw new MoveRefusedError(message);
}

/** Whether the row of this file is one of the removed ones. */
function hasFileOf(removed: RemovedRows, paths: ReadonlySet<string>): boolean {
  return removedValues(removed, "media_files", "path").some((value) => typeof value === "string" && paths.has(value));
}

/** The files that hold now what the earlier ones held. */
function holdersNow(db: Database, batch: Batch, removed: readonly RemovedRows[]): readonly MediaFileRow[] {
  const { itemId, module } = batch;
  if (batch.reason !== "replaced" || itemId === null || !isLibraryModule(module)) {
    return [];
  }
  const files = createMediaFilesRepository(db);
  const versions = new Set(removed.flatMap((rows) => removedValues(rows, "media_files", "version_id")));
  const own = files.findMediaFilesByItem(itemId).filter((file) => versions.has(file.versionId));
  if (libraryFor(module).wantedAs === "item") {
    return own;
  }
  const episodes = new Set(removed.flatMap((rows) => removedValues(rows, "episode_files", "episode_id")));
  return own.filter((file) => files.findEpisodeIds(file.id).some((episode) => episodes.has(episode)));
}

/** Refuses when the title the files belong to is gone or in another library. */
function assertHome(db: Database, batch: Batch): void {
  if (batch.reason === "deleted" && batch.itemId === null) {
    return;
  }
  const item = batch.itemId === null ? null : createLibraryRepository(db).findItemById(batch.itemId);
  if (item === null) {
    refuse(`"${batch.title}" is no longer in the library, so its files have nothing to come back to.`);
  }
  if (item.module !== batch.module) {
    refuse(`"${batch.title}" was moved to another library after that.`);
  }
}

/** Blocks the releases of files that made way, or the next search would fetch them again. */
function blockReleases(db: Database, holders: readonly MediaFileRow[]): readonly string[] {
  const downloads = createDownloadRepository(db);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const ids = new Set(holders.map((file) => file.sourceDownloadId));
  return [...ids].flatMap((id) => {
    const download = id === null ? null : downloads.findDownload(id);
    if (download === null || releases.isBlocklisted(download.releaseTitle)) {
      return [];
    }
    const { itemId, episodeId, releaseTitle, indexerId } = download;
    const reason = BLOCKED_ON_RESTORE;
    releases.addToBlocklist({ itemId, releaseTitle, indexerId, reason });
    recordBlockEvent({ downloads, library }, "release_blocked", { itemId, episodeId, releaseTitle, reason });
    return [releaseTitle];
  });
}

function refusedRows({ title, reason }: Batch, refused: "taken" | "orphaned"): never {
  if (refused === "orphaned") {
    refuse(`What "${title}" belonged to was removed as well, so it has nothing to come back to.`);
  }
  return refuse(
    reason === "deleted"
      ? `"${title}" or one of its files was added again meanwhile.`
      : `Something has taken the place of the files of "${title}" meanwhile.`,
  );
}

/** Writes the removed rows back; returns the id of the item they belong to. */
function restoreAll(db: Database, batch: Batch, removed: readonly RemovedRows[]): number | null {
  let { itemId } = batch;
  const versionOf = db.query<{ version: number | null }, [number]>(
    "SELECT version_id AS version FROM media_files WHERE id = ?",
  );
  for (const rows of removed) {
    const result = restoreRows(db, rows);
    if ("refused" in result) {
      return refusedRows(batch, result.refused);
    }
    if (rows.table === "items") {
      itemId = result.id;
    } else if (rows.table === "media_files") {
      const [before] = removedValues(rows, "media_files", "version_id");
      // Without its version it would count as a file of the title's own.
      if (before !== null && versionOf.get(result.id)?.version === null) {
        refuse(`The version of "${batch.title}" these files belong to was removed.`);
      }
    }
  }
  return itemId;
}

export interface RestoreDeps extends RecycleDeps {
  readonly publish?: PublishEvent | undefined;
}

interface Waiting {
  readonly batch: Batch;
  readonly module: LibraryModule;
  /** Those that are still on the disk. */
  readonly files: readonly WaitingFile[];
}

function readWaiting(db: Database, id: number): Waiting {
  const batch = db
    .query<Batch, [number]>(
      `SELECT id, module, item_id AS itemId, title, reason, folder, removed_rows AS removedRows
       FROM recycled WHERE id = ?`,
    )
    .get(id);
  const files = db
    .query<WaitingFile, [number]>(
      "SELECT path, recycled_path AS recycledPath FROM recycled_files WHERE recycled_id = ? ORDER BY id",
    )
    .all(id)
    .filter((file) => isThere(file.recycledPath));
  if (batch === null || files.length === 0 || !isLibraryModule(batch.module)) {
    return refuse("These files are no longer in the recycle folder.");
  }
  return { batch, module: batch.module, files };
}

/** Moves the files back and has the rows stored with them. */
function bringBack({ batch, files }: Waiting, store: () => void): void {
  const taken = files.find((file) => isThere(file.path));
  if (taken !== undefined) {
    refuse(`${taken.path} is there already.`);
  }
  const [root = ""] = files.map((file) => file.recycledPath.split(`${path.sep}${RECYCLE_FOLDER}${path.sep}`)[0]);
  try {
    renameAll(
      files.map((file) => ({ from: file.recycledPath, to: file.path })),
      { root, record: store },
    );
  } catch (error) {
    if (isConstraintError(error)) {
      refusedRows(batch, "taken");
    }
    throw error;
  }
}

/** Where the files that make way go; null when there are none. */
function swapFor(deps: RecycleDeps, { batch, module }: Waiting, holders: readonly MediaFileRow[]): RecycleBatch | null {
  if (holders.length === 0) {
    return null;
  }
  const { itemId, title } = batch;
  return (
    openRecycle(deps, { module, itemId, title, reason: "replaced" }) ??
    refuse("The newer files would have to go to the recycle folder, which is turned off.")
  );
}

function undoReplacementState(
  db: Database,
  itemId: number,
  parsed: NonNullable<ReturnType<typeof parseFilesDeletedData>>,
): void {
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  for (const created of parsed.createdBlocks) {
    // IDs can be reused by SQLite, so title and timestamp must match as well.
    const entry = db
      .query<{ release_title: string; reason: string; item_id: number | null }, [number, number, string, string]>(
        `SELECT release_title, reason, item_id FROM blocklist
         WHERE id = ? AND item_id = ? AND release_title = ? AND created_at = ?`,
      )
      .get(created.id, itemId, created.releaseTitle, created.createdAt);
    if (entry !== null && releases.removeFromBlocklist(created.id)) {
      recordBlockEvent({ downloads, library }, "release_unblocked", {
        itemId: entry.item_id,
        episodeId: null,
        releaseTitle: entry.release_title,
        reason: entry.reason,
      });
    }
  }
  const replacements = createReplacementRequestsRepository(db);
  const open = replacements.listForItem(itemId);
  for (const created of parsed.createdRequests) {
    const match = open.find(
      (row) =>
        row.id === created.id &&
        row.episodeId === created.episodeId &&
        row.versionId === created.versionId &&
        row.createdAt === created.createdAt,
    );
    if (match !== undefined) {
      replacements.remove(match.id);
    }
  }
}

function restorePriorMonitoring(db: Database, recycledId: number, itemId: number): void {
  const parsed = db
    .query<{ data: string }, [number]>(
      "SELECT data FROM history WHERE item_id = ? AND event_type = 'files_deleted' ORDER BY id DESC",
    )
    .all(itemId)
    .map(({ data }) => parseFilesDeletedData(data))
    .find((entry) => entry?.recycledId === recycledId);
  if (parsed === null || parsed === undefined) {
    return;
  }
  const library = createLibraryRepository(db);
  for (const episode of library.findEpisodesBySeries(itemId)) {
    const key = String(episode.id);
    const monitored = Object.hasOwn(parsed.priorEpisodes, key) ? parsed.priorEpisodes[key] : undefined;
    if (monitored !== undefined) {
      library.updateEpisodeMonitor(episode.id, monitored);
    }
  }
  for (const season of library.findSeasonsBySeries(itemId)) {
    const key = String(season.id);
    const monitored = Object.hasOwn(parsed.priorSeasons, key) ? parsed.priorSeasons[key] : undefined;
    if (monitored !== undefined) {
      library.updateSeasonMonitor(season.id, monitored);
    }
  }
  if (parsed.priorItemMonitor !== undefined) {
    library.updateItemMonitor(itemId, parsed.priorItemMonitor);
  }
  const versions = createVersionsRepository(db);
  for (const version of versions.ofItems([itemId])) {
    const key = String(version.id);
    const monitor = Object.hasOwn(parsed.priorVersions, key) ? parsed.priorVersions[key] : undefined;
    if (monitor !== undefined) {
      versions.update(version.id, { monitor });
    }
  }
  undoReplacementState(db, itemId, parsed);
}

/**
 * Puts a batch back, all or nothing. The files that replaced it go to the
 * recycle folder in turn. Throws a MoveRefusedError or RecycleError when it
 * cannot be done. Nothing is awaited, so no import comes in between.
 */
export function restoreRecycled(
  deps: RestoreDeps,
  id: number,
  record: (restored: RestoredBatch) => void,
): RestoredBatch {
  const { db, publish } = deps;
  const waiting = readWaiting(db, id);
  const { batch, module, files } = waiting;
  const { title, reason } = batch;
  const paths = files.map((file) => file.path);
  const present = new Set(paths);
  // A replaced file that is gone for good has no row to bring back.
  const removed = unpackRows(batch.removedRows).filter((rows) => reason !== "replaced" || hasFileOf(rows, present));
  assertHome(db, batch);
  const holders = holdersNow(db, batch, removed);

  const swap = swapFor(deps, waiting, holders);
  const done: RestoredBatch[] = [];
  const store = db.transaction((): void => {
    const making = holders.map((file) => removeRows(db, "media_files", file.id)).filter((rows) => rows !== null);
    swap?.note(making);
    const itemId = restoreAll(db, batch, removed) ?? refuse("These files belong to no title.");
    if (reason === "deleted") {
      removeExclusionForItemId(db, itemId);
      for (const entry of removed) {
        if (entry.table === "items") {
          reopenReportsForRestoredItem(db, entry, itemId);
        }
      }
    }
    const blocked = blockReleases(db, holders);
    if (reason === "deleted" && batch.itemId !== null) {
      restorePriorMonitoring(db, id, itemId);
    }
    createLibraryRepository(db).touchItem(itemId);
    db.query("DELETE FROM recycled WHERE id = ?").run(id);
    const restored: RestoredBatch = {
      module,
      itemId,
      title,
      reason,
      partOnly: reason === "deleted" && batch.itemId !== null,
      files: files.length,
      blocked,
    };
    record(restored);
    done.push(restored);
  });
  try {
    for (const { path: file } of holders) {
      swap?.take(file);
    }
    bringBack(waiting, store);
  } catch (error) {
    swap?.putBack();
    throw error;
  }
  swap?.finish();
  tidyBatch(
    files.map((file) => file.recycledPath),
    batch.folder,
  );
  const [restored = refuse("Nothing was changed.")] = done;
  if (holders.length > 0) {
    publish?.("media.deleted", { itemId: restored.itemId, paths: holders.map((file) => file.path) });
  }
  publish?.("media.restored", { itemId: restored.itemId, paths });
  return restored;
}

/**
 * Puts back every recycled batch sharing `group`; one batch that cannot come back
 * stays in the recycle folder and is reported while the remaining batches still restore.
 */
export function restoreRecycledGroup(
  deps: RestoreDeps,
  group: string,
  record: (restored: RestoredBatch) => void,
): RestoredGroup {
  if (group === "") {
    return { module: null, restored: [], failed: [] };
  }
  const rows = deps.db
    .query<{ id: number; module: string; title: string }, [string]>(
      "SELECT id, module, title FROM recycled WHERE batch_group = ? ORDER BY id ASC",
    )
    .all(group);
  const modules = new Set(rows.map(({ module: rowModule }) => rowModule));
  const [onlyModule] = modules;
  const module = modules.size === 1 && onlyModule !== undefined && isLibraryModule(onlyModule) ? onlyModule : null;
  const restored: RestoredBatch[] = [];
  const failed: { id: number; title: string; reason: string }[] = [];
  for (const row of rows) {
    try {
      restored.push(restoreRecycled(deps, row.id, record));
    } catch (error) {
      deps.logger?.warn("recycled group item not put back", { id: row.id, group, error });
      const known = error instanceof MoveRefusedError || error instanceof RecycleError;
      failed.push({ id: row.id, title: row.title, reason: known ? error.message : "A file could not be moved." });
    }
  }
  const [onlyFailed] = failed;
  if (restored.length > 0 && failed.length === 1 && onlyFailed !== undefined) {
    clearRecycledBatchGroup(deps.db, onlyFailed.id);
  }
  return { module, restored, failed };
}
