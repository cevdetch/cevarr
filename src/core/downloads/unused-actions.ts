import { realpath } from "node:fs/promises";
import path from "node:path";
import type { AbsentFolder } from "../library/gone-files";
import type { Logger } from "../logging";
import { isBelow } from "../media-servers/paths";
import type { DownloadClient } from "./client";
import { createClientAdapter } from "./client-adapters";
import { QUEUE_STATUSES } from "./queue-statuses";
import type { DownloadClientRow } from "./types";
import { listUnusedDownloads, MIN_UNUSED_AGE_MS, scanUnusedDownloads } from "./unused-downloads";
import type { UnusedDownloadEntry, UnusedDownloadsDeps, UnusedDownloadsReport, UnusedReason } from "./unused-downloads";
import { inspectDownloadPath, removeTreeWithoutFollowingSymlinks, statWithoutSymlinks } from "./unused-fs";
import type { PathInspection } from "./unused-fs";
import { isKeptUnusedKey } from "./unused-kept";
import { areActiveLibraryRootsHealthy, indexLibraryFiles, readMediaFilesWatermark } from "./unused-library";
import type { LibraryFileIndex } from "./unused-library";
import {
  buildProtectedContainers,
  clientLocalRoots,
  downloadKey,
  isPathWithin,
  localStoredSavePath,
  resolveClientItemPaths,
} from "./unused-paths";
import type { QueriedClient } from "./unused-paths";

const DEFAULT_DELETE_TIMEOUT_MS = 30_000;
const VALID_REASONS: readonly UnusedReason[] = ["unused", "library_copy", "partly_used", "leftover"];
const ACTIVE_QUEUE_STATUSES_JSON = JSON.stringify([...QUEUE_STATUSES].filter((status) => status !== "failed"));

export interface DeleteSnapshot {
  readonly key: string;
  readonly reason: UnusedReason;
  readonly usedFileCount: number;
}

export interface DeleteUnusedOutcome {
  readonly diskAbsent: boolean;
  readonly absentLibraryFolders: readonly AbsentFolder[];
  readonly deleted: readonly {
    readonly name: string;
    readonly reclaimableSize: number;
    readonly filesDeleted: boolean;
  }[];
  readonly stayed: readonly { readonly name: string; readonly reason: string }[];
  readonly failed: readonly { readonly name: string; readonly reason: string }[];
}

export interface DeleteUnusedDeps extends UnusedDownloadsDeps {
  readonly logger?: Logger | undefined;
}

interface LiveClientItemRef {
  readonly key: string;
  readonly clientId: number;
  readonly rawContentPath: string;
  readonly localPath: string | null;
  realPath: string | null | undefined;
}

interface ActiveQueueRow {
  readonly downloadClientId: number;
  readonly clientId: string;
  readonly savePath: string | null;
}

interface DeleteBatchContext {
  readonly deps: DeleteUnusedDeps;
  libraryIndex: LibraryFileIndex;
  mediaWatermark: string;
  readonly clientsById: ReadonlyMap<number, DownloadClientRow>;
  readonly adapters: Map<number, DownloadClient>;
  readonly remainingClientItems: Map<string, LiveClientItemRef>;
  protectedContainers: ReadonlySet<string>;
}

const deletingKeys = new Set<string>();

export function encodeDeleteSnapshot(entry: Pick<UnusedDownloadEntry, "key" | "reason" | "usedFileCount">): string {
  return JSON.stringify([entry.key, entry.reason, entry.usedFileCount]);
}

export function parseDeleteSnapshot(raw: string): DeleteSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 3) {
      return null;
    }
    const key: unknown = parsed[0];
    const rawReason: unknown = parsed[1];
    const usedFileCount: unknown = parsed[2];
    const reason = typeof rawReason === "string" ? VALID_REASONS.find((entry) => entry === rawReason) : undefined;
    if (
      typeof key !== "string" ||
      key === "" ||
      reason === undefined ||
      typeof usedFileCount !== "number" ||
      !Number.isInteger(usedFileCount) ||
      usedFileCount < 0
    ) {
      return null;
    }
    return { key, reason, usedFileCount };
  } catch {
    return null;
  }
}

function buildRemainingClientItems(queried: readonly QueriedClient[]): Map<string, LiveClientItemRef> {
  const map = new Map<string, LiveClientItemRef>();
  for (const { client, items } of queried) {
    const localRoots = clientLocalRoots(client);
    for (const item of items) {
      const { sourcePath } = resolveClientItemPaths(client, localRoots, item);
      const key = downloadKey(client.id, item.id);
      map.set(key, {
        key,
        clientId: client.id,
        rawContentPath: item.contentPath.trim().replace(/\/+$/u, ""),
        localPath: sourcePath,
        realPath: undefined,
      });
    }
  }
  return map;
}

async function resolveOptionalRealPath(target: string): Promise<string | null> {
  try {
    return path.resolve(await realpath(target));
  } catch {
    return null;
  }
}

function pathsOverlap(left: string, right: string): boolean {
  return isPathWithin(left, right) || isPathWithin(right, left);
}

function sharesClientContentPath(self: LiveClientItemRef | undefined, other: LiveClientItemRef): boolean {
  return (
    self !== undefined &&
    self.rawContentPath !== "" &&
    other.clientId === self.clientId &&
    other.rawContentPath === self.rawContentPath
  );
}

async function cachedRealPath(ref: LiveClientItemRef): Promise<string | null> {
  if (ref.realPath === undefined) {
    ref.realPath = ref.localPath === null ? null : await resolveOptionalRealPath(ref.localPath);
  }
  return ref.realPath;
}

/** True when another client download not yet removed shares or overlaps `live.path` (cross-seeding). */
async function isSharedWithOtherClientItem(
  live: UnusedDownloadEntry,
  remaining: ReadonlyMap<string, LiveClientItemRef>,
): Promise<boolean> {
  if (live.clientId === null || live.externalId === null) {
    return false;
  }
  const selfKey = downloadKey(live.clientId, live.externalId);
  const self = remaining.get(selfKey);
  let liveReal: string | null | undefined;
  for (const other of remaining.values()) {
    if (other.key === selfKey) {
      continue;
    }
    if (sharesClientContentPath(self, other)) {
      return true;
    }
    if (other.localPath === null) {
      continue;
    }
    if (pathsOverlap(live.path, other.localPath)) {
      return true;
    }
    if (liveReal === undefined) {
      // eslint-disable-next-line eslint/no-await-in-loop -- resolves live realpath once on first non-trivial candidate
      liveReal = await resolveOptionalRealPath(live.path);
    }
    if (liveReal === null) {
      continue;
    }
    // eslint-disable-next-line eslint/no-await-in-loop -- resolves each distinct client item's realpath at most once
    const otherReal = await cachedRealPath(other);
    if (otherReal !== null && pathsOverlap(liveReal, otherReal)) {
      return true;
    }
  }
  return false;
}

function isQueuedInDb(batch: Pick<DeleteBatchContext, "deps" | "clientsById">, entry: UnusedDownloadEntry): boolean {
  const rows = batch.deps.db
    .query<ActiveQueueRow, [string]>(
      `SELECT download_client_id AS downloadClientId, client_id AS clientId, save_path AS savePath
       FROM downloads
       WHERE status IN (SELECT value FROM json_each(?))`,
    )
    .all(ACTIVE_QUEUE_STATUSES_JSON);
  const expectedClient =
    entry.kind === "client" && entry.clientId !== null && entry.externalId !== null
      ? downloadKey(entry.clientId, entry.externalId)
      : null;
  for (const row of rows) {
    if (expectedClient !== null && downloadKey(row.downloadClientId, row.clientId) === expectedClient) {
      return true;
    }
    const client = batch.clientsById.get(row.downloadClientId);
    const localPath = client === undefined ? null : localStoredSavePath(client, row.savePath ?? "");
    if (localPath !== null && (localPath === entry.path || isBelow(entry.path, localPath))) {
      return true;
    }
  }
  return false;
}

type RecheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly diskAbsent: true; readonly absentLibraryFolders: readonly AbsentFolder[] }
  | { readonly ok: false; readonly diskAbsent: false; readonly reason: string };

function syncDbStayReason(
  batch: Pick<DeleteBatchContext, "deps" | "clientsById">,
  entry: UnusedDownloadEntry,
): string | null {
  if (isKeptUnusedKey(batch.deps.db, entry.key)) {
    return "Marked as kept.";
  }
  if (isQueuedInDb(batch, entry)) {
    return "Now waiting for import.";
  }
  return null;
}

function inspectStayReason(input: {
  readonly entry: UnusedDownloadEntry;
  readonly snapshot: DeleteSnapshot;
  readonly inspection: PathInspection;
  readonly nowMs: number;
}): string | null {
  const { entry, snapshot, inspection, nowMs } = input;
  if (inspection.status === "missing") {
    return "Its files are no longer at that path.";
  }
  if (inspection.status !== "ok") {
    return "Contains a symbolic link or unreadable file.";
  }
  if (
    nowMs - entry.completedAt < MIN_UNUSED_AGE_MS ||
    (entry.ageFromDisk && nowMs - inspection.newestMtimeMs < MIN_UNUSED_AGE_MS)
  ) {
    return "Files in this folder changed less than a day ago.";
  }
  if (inspection.inPlaceUsed) {
    return "A library file lives inside this download folder.";
  }
  if (inspection.usedFileCount > 0 && inspection.unusedMediaCount === 0) {
    return "The library uses it now.";
  }
  if (
    (snapshot.reason !== "partly_used" && inspection.usedFileCount > 0) ||
    inspection.usedFileCount > snapshot.usedFileCount
  ) {
    return "The library started using files from it while the page was open.";
  }
  return null;
}

async function ensureFreshLibraryIndex(batch: DeleteBatchContext, entry: UnusedDownloadEntry): Promise<RecheckOutcome> {
  const syncReason = syncDbStayReason(batch, entry);
  if (syncReason !== null) {
    return { ok: false, diskAbsent: false, reason: syncReason };
  }
  let needsFullIndex = readMediaFilesWatermark(batch.deps.db) !== batch.mediaWatermark;
  if (!needsFullIndex) {
    const healthy = await areActiveLibraryRootsHealthy(batch.libraryIndex.rootProbes);
    needsFullIndex = !healthy;
  }
  if (!needsFullIndex) {
    return { ok: true };
  }
  // Check queue & kept synchronously right before `indexLibraryFiles` reads `media_files` (zero await in between).
  const beforeScanReason = syncDbStayReason(batch, entry);
  if (beforeScanReason !== null) {
    return { ok: false, diskAbsent: false, reason: beforeScanReason };
  }
  const beforeScanWatermark = readMediaFilesWatermark(batch.deps.db);
  const freshIndex = await indexLibraryFiles(batch.deps.db, batch.deps.library, batch.deps.activeModules);
  batch.libraryIndex = freshIndex;
  batch.mediaWatermark = beforeScanWatermark;
  batch.protectedContainers = buildProtectedContainers(
    [...batch.clientsById.values()],
    batch.deps.activeModules,
    freshIndex.libraryRoots,
  );
  if (freshIndex.absentLibraryFolders.length > 0) {
    return { ok: false, diskAbsent: true, absentLibraryFolders: freshIndex.absentLibraryFolders };
  }
  return { ok: true };
}

/**
 * Re-verifies right before mutating a single entry, ending with a synchronous check of kept keys,
 * active queue rows, and `media_files` watermark with no await between it and deletion (Rules 4, 5, 6, 8).
 */
async function recheckEntryBeforeDelete(
  batch: DeleteBatchContext,
  entry: UnusedDownloadEntry,
  snapshot: DeleteSnapshot,
): Promise<RecheckOutcome> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // eslint-disable-next-line eslint/no-await-in-loop -- refreshes index at most once if media_files changed mid-check
    const fresh = await ensureFreshLibraryIndex(batch, entry);
    if (!fresh.ok) {
      return fresh;
    }
    // eslint-disable-next-line eslint/no-await-in-loop -- inspects the target path against the current library index
    const inspection = await inspectDownloadPath({
      baseRoot: entry.baseRoot,
      targetPath: entry.path,
      module: entry.module,
      inodes: batch.libraryIndex.inodes,
      mediaFileAncestors: batch.libraryIndex.mediaFileAncestors,
    });
    const stay = inspectStayReason({ entry, snapshot, inspection, nowMs: (batch.deps.now ?? Date.now)() });
    if (stay !== null) {
      return { ok: false, diskAbsent: false, reason: stay };
    }
    const postAwaitReason = syncDbStayReason(batch, entry);
    if (postAwaitReason !== null) {
      return { ok: false, diskAbsent: false, reason: postAwaitReason };
    }
    if (readMediaFilesWatermark(batch.deps.db) === batch.mediaWatermark) {
      return { ok: true };
    }
  }
  return { ok: false, diskAbsent: false, reason: "The library changed while checking this download." };
}

function stayedReasonForMissing(
  report: UnusedDownloadsReport,
  key: string,
): { readonly name: string; readonly reason: string } {
  const kept = report.keptEntries.find((entry) => entry.key === key);
  if (kept !== undefined) {
    return { name: kept.name, reason: "Marked as kept." };
  }
  if (report.leftoversSkipped && key.startsWith("leftover:")) {
    return { name: path.basename(key.slice("leftover:".length)), reason: "A download client did not answer." };
  }
  const fallback = key.startsWith("leftover:") ? path.basename(key.slice("leftover:".length)) : key;
  return { name: fallback, reason: "The library uses it now or it is no longer listed." };
}

async function getCachedAdapter(batch: DeleteBatchContext, client: DownloadClientRow): Promise<DownloadClient> {
  const cached = batch.adapters.get(client.id);
  if (cached !== undefined) {
    return cached;
  }
  const timeoutMs = batch.deps.timeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
  const adapter =
    batch.deps.adapterFor === undefined ? createClientAdapter(client, { timeoutMs }) : batch.deps.adapterFor(client);
  await adapter.login();
  batch.adapters.set(client.id, adapter);
  return adapter;
}

async function removeUnusedPath(batch: DeleteBatchContext, live: UnusedDownloadEntry): Promise<void> {
  await removeTreeWithoutFollowingSymlinks({
    baseRoot: live.baseRoot,
    targetPath: live.path,
    protectedContainers: batch.protectedContainers,
    mediaFileAncestors: batch.libraryIndex.mediaFileAncestors,
  });
}

async function deleteOneEntry(
  batch: DeleteBatchContext,
  live: UnusedDownloadEntry,
  snapshot: DeleteSnapshot,
): Promise<
  | { readonly kind: "deleted"; readonly filesDeleted: boolean }
  | { readonly kind: "diskAbsent"; readonly absentLibraryFolders: readonly AbsentFolder[] }
  | { readonly kind: "stayed"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }
> {
  if (live.kind === "client") {
    if (live.clientId === null || live.externalId === null) {
      return { kind: "failed", reason: "Download client entry is incomplete." };
    }
    const client = batch.deps.downloads.findDownloadClient(live.clientId);
    if (client === null || !client.enabled) {
      return { kind: "failed", reason: "Its download client is disabled or gone." };
    }
    const adapter = await getCachedAdapter(batch, client);
    const shared = await isSharedWithOtherClientItem(live, batch.remainingClientItems);
    const recheck = await recheckEntryBeforeDelete(batch, live, snapshot);
    if (!recheck.ok) {
      return recheck.diskAbsent
        ? { kind: "diskAbsent", absentLibraryFolders: recheck.absentLibraryFolders }
        : { kind: "stayed", reason: recheck.reason };
    }
    // Delete completed SABnzbd files before removing history so a disk error never orphans files.
    if (client.type === "sabnzbd" && !shared) {
      await removeUnusedPath(batch, live);
    }
    await adapter.remove(live.externalId, !shared);
    batch.remainingClientItems.delete(downloadKey(live.clientId, live.externalId));
    return { kind: "deleted", filesDeleted: !shared };
  }

  const recheck = await recheckEntryBeforeDelete(batch, live, snapshot);
  if (!recheck.ok) {
    return recheck.diskAbsent
      ? { kind: "diskAbsent", absentLibraryFolders: recheck.absentLibraryFolders }
      : { kind: "stayed", reason: recheck.reason };
  }
  await removeUnusedPath(batch, live);
  return { kind: "deleted", filesDeleted: true };
}

function preDeleteStayReason(live: UnusedDownloadEntry, snapshot: DeleteSnapshot): string | null {
  if (live.inPlaceUsed) {
    return "A library file lives inside this download folder.";
  }
  if (
    (snapshot.reason !== "partly_used" && live.reason === "partly_used") ||
    live.usedFileCount > snapshot.usedFileCount
  ) {
    return "The library started using files from it while the page was open.";
  }
  return deletingKeys.has(live.key) ? "Already being deleted." : null;
}

/**
 * Deletes confirmed unused downloads after re-checking every entry live (Rules 5, 6, 7, 8).
 * Never deletes when a library disk looks absent, never touches in-place library files, and isolates failures per entry.
 */
export async function deleteUnusedDownloads(
  deps: DeleteUnusedDeps,
  requested: readonly DeleteSnapshot[],
): Promise<DeleteUnusedOutcome> {
  const scan = await scanUnusedDownloads({ ...deps, timeoutMs: deps.timeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS });
  const { report } = scan;
  if (report.absentLibraryFolders.length > 0) {
    return {
      diskAbsent: true,
      absentLibraryFolders: report.absentLibraryFolders,
      deleted: [],
      stayed: [],
      failed: [],
    };
  }
  const allClients = deps.downloads.listDownloadClients();
  const batch: DeleteBatchContext = {
    deps,
    libraryIndex: scan.libraryIndex,
    mediaWatermark: scan.mediaWatermark,
    clientsById: new Map(allClients.map((client) => [client.id, client])),
    adapters: new Map(scan.adapters),
    remainingClientItems: buildRemainingClientItems(scan.queried),
    protectedContainers: buildProtectedContainers(allClients, deps.activeModules, scan.libraryIndex.libraryRoots),
  };
  const unique = [...new Map(requested.map((item) => [item.key, item])).values()];
  const liveByKey = new Map(report.entries.map((entry) => [entry.key, entry]));
  const deleted: { name: string; reclaimableSize: number; filesDeleted: boolean }[] = [];
  const stayed: { name: string; reason: string }[] = [];
  const failed: { name: string; reason: string }[] = [];

  for (const snapshot of unique) {
    const live = liveByKey.get(snapshot.key);
    if (live === undefined) {
      stayed.push(stayedReasonForMissing(report, snapshot.key));
      continue;
    }
    const stayReason = preDeleteStayReason(live, snapshot);
    if (stayReason !== null) {
      stayed.push({ name: live.name, reason: stayReason });
      continue;
    }
    deletingKeys.add(live.key);
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- serial deletion re-checks live disk/library state before each entry
      const outcome = await deleteOneEntry(batch, live, snapshot);
      if (outcome.kind === "diskAbsent") {
        return {
          diskAbsent: true,
          absentLibraryFolders: outcome.absentLibraryFolders,
          deleted,
          stayed,
          failed,
        };
      }
      if (outcome.kind === "deleted") {
        const freed = outcome.filesDeleted ? live.reclaimableSize : 0;
        deps.logger?.info("unused download deleted", {
          kind: live.kind,
          name: live.name,
          path: live.path,
          reclaimableSize: freed,
          filesDeleted: outcome.filesDeleted,
        });
        deleted.push({ name: live.name, reclaimableSize: freed, filesDeleted: outcome.filesDeleted });
      } else if (outcome.kind === "stayed") {
        stayed.push({ name: live.name, reason: outcome.reason });
      } else {
        failed.push({ name: live.name, reason: outcome.reason });
      }
    } catch (error) {
      const reason = error instanceof Error && error.message !== "" ? error.message : "Could not be deleted.";
      deps.logger?.warn("unused download deletion failed", { name: live.name, path: live.path, error: reason });
      failed.push({ name: live.name, reason });
    } finally {
      deletingKeys.delete(live.key);
    }
  }
  return { diskAbsent: false, absentLibraryFolders: [], deleted, stayed, failed };
}

/** Finds a live unused entry (including kept ones) for handing off to an item's manual import page. */
export async function findUnusedEntryForImport(
  deps: UnusedDownloadsDeps,
  key: string,
): Promise<{ readonly report: UnusedDownloadsReport; readonly entry: UnusedDownloadEntry | null }> {
  const report = await listUnusedDownloads(deps);
  if (report.absentLibraryFolders.length > 0 || key === "") {
    return { report, entry: null };
  }
  const entry = [...report.entries, ...report.keptEntries].find((item) => item.key === key) ?? null;
  return { report, entry };
}

/** Validates that a manual import path stays inside the verified download entry without symlinks (Rule 8). */
export async function verifyImportSubpath(entry: UnusedDownloadEntry, requestedPath: string): Promise<string | null> {
  const trimmed = requestedPath.trim();
  if (trimmed === "" || !path.isAbsolute(trimmed)) {
    return null;
  }
  const normalized = path.resolve(trimmed);
  if (!isPathWithin(entry.path, normalized)) {
    return null;
  }
  const checked = await statWithoutSymlinks(entry.baseRoot, normalized);
  return checked.status === "ok" ? normalized : null;
}
