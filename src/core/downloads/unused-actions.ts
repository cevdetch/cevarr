import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { AbsentFolder } from "../library/gone-files";
import type { Logger } from "../logging";
import { isBelow } from "../media-servers/paths";
import type { DownloadClient } from "./client";
import { createClientAdapter } from "./client-adapters";
import { QUEUE_STATUSES } from "./queue-statuses";
import type { DownloadClientRow } from "./types";
import { listUnusedDownloads } from "./unused-downloads";
import type { UnusedDownloadEntry, UnusedDownloadsDeps, UnusedDownloadsReport, UnusedReason } from "./unused-downloads";
import { indexLibraryFiles, inspectDownloadPath, statWithoutSymlinks } from "./unused-fs";
import type { LibraryFileIndex } from "./unused-fs";
import { readKeptUnusedKeys } from "./unused-kept";
import {
  clientLocalRoots,
  createPathOverlapIndex,
  isPathWithin,
  localStoredSavePath,
  pathAndAncestors,
} from "./unused-paths";
import { categoryFor } from "./service";

const DEFAULT_DELETE_TIMEOUT_MS = 30_000;
const VALID_REASONS: readonly UnusedReason[] = ["unused", "library_copy", "partly_used", "leftover"];

export interface DeleteSnapshot {
  readonly key: string;
  readonly reason: UnusedReason;
  readonly usedFileCount: number;
}

export interface DeleteUnusedOutcome {
  readonly diskAbsent: boolean;
  readonly absentLibraryFolders: readonly AbsentFolder[];
  readonly deleted: readonly { readonly name: string; readonly reclaimableSize: number }[];
  readonly stayed: readonly { readonly name: string; readonly reason: string }[];
  readonly failed: readonly { readonly name: string; readonly reason: string }[];
}

export interface DeleteUnusedDeps extends UnusedDownloadsDeps {
  readonly logger?: Logger | undefined;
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

async function removeDirContentsWithoutSymlinks(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    // eslint-disable-next-line eslint/no-await-in-loop -- serial bottom-up removal never follows symlinks
    const stats = await lstat(child);
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      // eslint-disable-next-line eslint/no-await-in-loop -- removes nested directories bottom-up
      await removeDirContentsWithoutSymlinks(child);
      // eslint-disable-next-line eslint/no-await-in-loop -- removes now-empty directory
      await rmdir(child);
    } else {
      // Unlinks regular files and symlinks themselves without touching symlink targets.
      // eslint-disable-next-line eslint/no-await-in-loop -- serial unlink inside one download folder
      await unlink(child);
    }
  }
}

/**
 * Deletes a file or directory strictly inside `baseRoot` without following symlinks (Rule 8).
 * Never removes `baseRoot`, any container folder, or any path overlapping a library root.
 */
export async function removeTreeWithoutFollowingSymlinks(options: {
  readonly baseRoot: string;
  readonly targetPath: string;
  readonly libraryRoots: readonly string[];
  readonly protectedContainers: ReadonlySet<string>;
}): Promise<void> {
  const { baseRoot, targetPath, libraryRoots, protectedContainers } = options;
  if (!path.isAbsolute(baseRoot) || !path.isAbsolute(targetPath) || !isBelow(baseRoot, targetPath)) {
    throw new Error("Refused to delete a path outside the download folder.");
  }
  if (protectedContainers.has(targetPath)) {
    throw new Error("Refused to delete a protected root or category folder.");
  }
  const checked = await statWithoutSymlinks(baseRoot, targetPath);
  if (checked.status === "missing") {
    return;
  }
  if (checked.status !== "ok") {
    throw new Error("Path contains a symbolic link or cannot be read.");
  }
  const realBase = path.resolve(await realpath(baseRoot));
  const realTarget = path.resolve(await realpath(targetPath));
  if (
    !isBelow(realBase, realTarget) ||
    protectedContainers.has(realTarget) ||
    createPathOverlapIndex(libraryRoots).overlaps(realTarget)
  ) {
    throw new Error("Refused to delete a path overlapping a library or protected folder.");
  }
  if (checked.stats.isFile()) {
    await unlink(targetPath);
    return;
  }
  if (!checked.stats.isDirectory()) {
    throw new Error("Refused to delete a non-regular download entry.");
  }
  await removeDirContentsWithoutSymlinks(targetPath);
  await rmdir(targetPath);
}

function buildProtectedContainers(
  deps: Pick<UnusedDownloadsDeps, "downloads" | "activeModules">,
  libraryRoots: readonly string[],
): ReadonlySet<string> {
  const containers = new Set<string>(libraryRoots);
  for (const client of deps.downloads.listDownloadClients()) {
    for (const root of clientLocalRoots(client)) {
      containers.add(root);
      for (const module of deps.activeModules) {
        const category = categoryFor(client, module).trim();
        if (
          category !== "" &&
          category !== "." &&
          category !== ".." &&
          !category.includes("/") &&
          !category.includes("\\")
        ) {
          containers.add(path.resolve(root, category));
        }
      }
    }
  }
  return pathAndAncestors(containers);
}

function isQueuedInDb(deps: Pick<UnusedDownloadsDeps, "downloads">, entry: UnusedDownloadEntry): boolean {
  const allClients = new Map(deps.downloads.listDownloadClients().map((client) => [client.id, client]));
  const expectedClient =
    entry.kind === "client" && entry.clientId !== null && entry.externalId !== null
      ? `${String(entry.clientId)}:${entry.externalId.toLowerCase()}`
      : null;
  for (const row of deps.downloads.listDownloads()) {
    if (!QUEUE_STATUSES.has(row.status) || row.status === "failed") {
      continue;
    }
    if (expectedClient !== null && `${String(row.downloadClientId)}:${row.clientId.toLowerCase()}` === expectedClient) {
      return true;
    }
    const client = allClients.get(row.downloadClientId);
    const localPath = client === undefined ? null : localStoredSavePath(client, row.savePath);
    if (localPath !== null && (localPath === entry.path || isBelow(entry.path, localPath))) {
      return true;
    }
  }
  return false;
}

type RecheckOutcome =
  | { readonly ok: true; readonly libraryIndex: LibraryFileIndex }
  | { readonly ok: false; readonly diskAbsent: true; readonly absentLibraryFolders: readonly AbsentFolder[] }
  | { readonly ok: false; readonly diskAbsent: false; readonly reason: string };

/**
 * Re-verifies right before mutating a single entry (with no await between this check and deletion)
 * so an import, disk unmount, keep, or symlink swap during an earlier entry's await cannot lose data (Rules 5, 6, 8).
 */
async function recheckEntryBeforeDelete(
  deps: UnusedDownloadsDeps,
  entry: UnusedDownloadEntry,
  snapshot: DeleteSnapshot,
): Promise<RecheckOutcome> {
  const libraryIndex = await indexLibraryFiles(deps.db, deps.library, deps.activeModules);
  if (libraryIndex.absentLibraryFolders.length > 0) {
    return { ok: false, diskAbsent: true, absentLibraryFolders: libraryIndex.absentLibraryFolders };
  }
  if (readKeptUnusedKeys(deps.db).has(entry.key)) {
    return { ok: false, diskAbsent: false, reason: "Marked as kept." };
  }
  if (isQueuedInDb(deps, entry)) {
    return { ok: false, diskAbsent: false, reason: "Now waiting for import." };
  }
  const inspection = await inspectDownloadPath({
    baseRoot: entry.baseRoot,
    targetPath: entry.path,
    module: entry.module,
    inodes: libraryIndex.inodes,
    mediaFileAncestors: libraryIndex.mediaFileAncestors,
  });
  if (inspection.status === "uncertain") {
    return { ok: false, diskAbsent: false, reason: "Contains a symbolic link or unreadable file." };
  }
  if (inspection.status === "ok") {
    if (inspection.inPlaceUsed) {
      return { ok: false, diskAbsent: false, reason: "A library file lives inside this download folder." };
    }
    if (inspection.usedFileCount > 0 && inspection.unusedMediaCount === 0) {
      return { ok: false, diskAbsent: false, reason: "The library uses it now." };
    }
    if (
      (snapshot.reason !== "partly_used" && inspection.usedFileCount > 0) ||
      inspection.usedFileCount > snapshot.usedFileCount
    ) {
      return {
        ok: false,
        diskAbsent: false,
        reason: "The library started using files from it while the page was open.",
      };
    }
  }
  return { ok: true, libraryIndex };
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

async function deleteOneEntry(
  deps: DeleteUnusedDeps,
  live: UnusedDownloadEntry,
  snapshot: DeleteSnapshot,
): Promise<
  | { readonly kind: "deleted" }
  | { readonly kind: "diskAbsent"; readonly absentLibraryFolders: readonly AbsentFolder[] }
  | { readonly kind: "stayed"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }
> {
  const adapterFor =
    deps.adapterFor ??
    ((client: DownloadClientRow, signal?: AbortSignal): DownloadClient => createClientAdapter(client, { signal }));

  if (live.kind === "client") {
    if (live.clientId === null || live.externalId === null) {
      return { kind: "failed", reason: "Download client entry is incomplete." };
    }
    const client = deps.downloads.findDownloadClient(live.clientId);
    if (client === null || !client.enabled) {
      return { kind: "failed", reason: "Its download client is disabled or gone." };
    }
    const adapter = adapterFor(client, AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS));
    await adapter.login();
    const recheck = await recheckEntryBeforeDelete(deps, live, snapshot);
    if (!recheck.ok) {
      return recheck.diskAbsent
        ? { kind: "diskAbsent", absentLibraryFolders: recheck.absentLibraryFolders }
        : { kind: "stayed", reason: recheck.reason };
    }
    await adapter.remove(live.externalId, true);
    // SABnzbd's history delete removes only the history record; completed files stay on disk until removed.
    if (client.type === "sabnzbd") {
      await removeTreeWithoutFollowingSymlinks({
        baseRoot: live.baseRoot,
        targetPath: live.path,
        libraryRoots: recheck.libraryIndex.libraryRoots,
        protectedContainers: buildProtectedContainers(deps, recheck.libraryIndex.libraryRoots),
      });
    }
    return { kind: "deleted" };
  }

  const recheck = await recheckEntryBeforeDelete(deps, live, snapshot);
  if (!recheck.ok) {
    return recheck.diskAbsent
      ? { kind: "diskAbsent", absentLibraryFolders: recheck.absentLibraryFolders }
      : { kind: "stayed", reason: recheck.reason };
  }
  await removeTreeWithoutFollowingSymlinks({
    baseRoot: live.baseRoot,
    targetPath: live.path,
    libraryRoots: recheck.libraryIndex.libraryRoots,
    protectedContainers: buildProtectedContainers(deps, recheck.libraryIndex.libraryRoots),
  });
  return { kind: "deleted" };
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
  const report = await listUnusedDownloads(deps);
  if (report.absentLibraryFolders.length > 0) {
    return {
      diskAbsent: true,
      absentLibraryFolders: report.absentLibraryFolders,
      deleted: [],
      stayed: [],
      failed: [],
    };
  }
  const unique = [...new Map(requested.map((item) => [item.key, item])).values()];
  const liveByKey = new Map(report.entries.map((entry) => [entry.key, entry]));
  const deleted: { name: string; reclaimableSize: number }[] = [];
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
      const outcome = await deleteOneEntry(deps, live, snapshot);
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
        deps.logger?.info("unused download deleted", {
          kind: live.kind,
          name: live.name,
          path: live.path,
          reclaimableSize: live.reclaimableSize,
        });
        deleted.push({ name: live.name, reclaimableSize: live.reclaimableSize });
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
