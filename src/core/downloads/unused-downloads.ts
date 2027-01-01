import type { Database } from "bun:sqlite";
import path from "node:path";
import type { LibraryModule } from "../libraries";
import type { AbsentFolder } from "../library/gone-files";
import type { LibraryRepository } from "../library/repository";
import { forEachLimited } from "../limited";
import type { ClientItem, DownloadClient } from "./client";
import { createClientAdapter } from "./client-adapters";
import type { DownloadClientRow, DownloadRepository, DownloadRow } from "./types";
import { collectUnclaimedChildren, inspectDownloadPath, resolveRealBaseRoots } from "./unused-fs";
import type { InspectedTitle } from "./unused-fs";
import { readKeptUnusedKeys, unusedEntryKey } from "./unused-kept";
import { FS_CONCURRENCY, indexLibraryFiles, readMediaFilesWatermark } from "./unused-library";
import type { LibraryFileIndex } from "./unused-library";
import {
  cevarrCategoriesFor,
  clientLocalRoots,
  collectDownloadMaps,
  collectFoldersAndContainers,
  createPathOverlapIndex,
  downloadKey,
  parseIsoMs,
  pathAndAncestors,
  resolveClientItemPaths,
} from "./unused-paths";
import type { CategoryFolder, DownloadMaps, QueriedClient } from "./unused-paths";

/** Minimum age after completion before a download or leftover folder is listed (Rule 4). */
export const MIN_UNUSED_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLIENT_TIMEOUT_MS = 10_000;

export type UnusedReason = "unused" | "library_copy" | "partly_used" | "leftover";

export interface UnusedDownloadEntry {
  readonly key: string;
  readonly kind: "client" | "leftover";
  readonly reason: UnusedReason;
  readonly module: LibraryModule;
  readonly name: string;
  readonly path: string;
  readonly baseRoot: string;
  readonly size: number;
  /** Bytes not shared with the library (equals `size` except for `partly_used`). */
  readonly reclaimableSize: number;
  /** Completion time (or newest disk mtime for leftovers) in Unix ms. */
  readonly completedAt: number;
  /** True when age is derived from disk mtimes (leftovers or client items without a completion timestamp). */
  readonly ageFromDisk: boolean;
  readonly category: string;
  /** Share ratio when reported by a torrent client; null for Usenet or leftovers. */
  readonly ratio: number | null;
  readonly clientId: number | null;
  readonly clientName: string | null;
  readonly externalId: string | null;
  readonly downloadId: number | null;
  readonly usedFileCount: number;
  /** True when a library file (or symlink target) lives at or inside `path` (never deletable). */
  readonly inPlaceUsed: boolean;
  /** Titles in the library that still use files of this entry (non-empty for `partly_used`). */
  readonly usedTitles: readonly InspectedTitle[];
}

export interface UnreachableClient {
  readonly id: number;
  readonly name: string;
  readonly reason: string;
}

export interface UnusedDownloadsReport {
  readonly entries: readonly UnusedDownloadEntry[];
  /** Currently-unused entries hidden because the admin marked them as kept. */
  readonly keptEntries: readonly UnusedDownloadEntry[];
  /** Deduplicated reclaimable size across active (non-kept) entries sharing paths or hardlinked inodes. */
  readonly totalSize: number;
  /** Library root folders that look absent or unreadable (Rule 6). */
  readonly absentLibraryFolders: readonly AbsentFolder[];
  /** Enabled clients that failed to answer (Rule 7). */
  readonly unreachableClients: readonly UnreachableClient[];
  /** True when leftover folder detection was skipped because a client did not answer (Rule 7). */
  readonly leftoversSkipped: boolean;
  /** True when at least one download client is enabled. */
  readonly hasClients: boolean;
}

export interface UnusedDownloadsDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly activeModules: readonly LibraryModule[];
  readonly adapterFor?: (client: DownloadClientRow, signal?: AbortSignal) => DownloadClient;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface UnusedDownloadsScan {
  readonly report: UnusedDownloadsReport;
  readonly queried: readonly QueriedClient[];
  readonly adapters: ReadonlyMap<number, DownloadClient>;
  readonly libraryIndex: LibraryFileIndex;
  readonly mediaWatermark: string;
}

interface CandidateClientItem {
  readonly client: DownloadClientRow;
  readonly item: ClientItem;
  readonly module: LibraryModule;
  readonly sourcePath: string;
  readonly baseRoot: string;
  readonly matchedImported: DownloadRow | undefined;
  readonly importedIds: readonly number[];
  readonly knownCompletedAt: number | null;
}

interface InspectedEntry {
  readonly entry: UnusedDownloadEntry;
  readonly unusedInodes: ReadonlyMap<string, number>;
}

async function queryClients(
  clients: readonly DownloadClientRow[],
  options: {
    readonly activeModules: readonly LibraryModule[];
    readonly adapterFor: (client: DownloadClientRow) => DownloadClient;
  },
): Promise<{
  readonly queried: readonly QueriedClient[];
  readonly unreachable: readonly UnreachableClient[];
  readonly adapters: ReadonlyMap<number, DownloadClient>;
}> {
  const queried: QueriedClient[] = [];
  const unreachable: UnreachableClient[] = [];
  const adapters = new Map<number, DownloadClient>();
  await Promise.all(
    clients.map(async (client) => {
      try {
        const adapter = options.adapterFor(client);
        await adapter.login();
        const items = await adapter.list();
        adapters.set(client.id, adapter);
        queried.push({ client, items, categories: cevarrCategoriesFor(client, options.activeModules) });
      } catch (error) {
        unreachable.push({
          id: client.id,
          name: client.name,
          reason: error instanceof Error && error.message !== "" ? error.message : "The client did not answer.",
        });
      }
    }),
  );
  unreachable.sort((a, b) => a.name.localeCompare(b.name));
  return { queried, unreachable, adapters };
}

function toCandidate(
  entry: {
    readonly client: DownloadClientRow;
    readonly item: ClientItem;
    readonly categories: ReadonlyMap<string, LibraryModule>;
  },
  context: {
    readonly sourcePath: string | null;
    readonly baseRoot: string | null;
    readonly queuedKeys: ReadonlySet<string>;
    readonly importedByKey: ReadonlyMap<string, DownloadRow>;
    readonly importedIdsByKey: ReadonlyMap<string, readonly number[]>;
    readonly nowMs: number;
  },
): CandidateClientItem | null {
  if (context.sourcePath === null || context.baseRoot === null || entry.item.state !== "completed") {
    return null;
  }
  const module = entry.categories.get(entry.item.category.trim().toLowerCase());
  const key = downloadKey(entry.client.id, entry.item.id);
  if (module === undefined || context.queuedKeys.has(key)) {
    return null;
  }
  const matchedImported = context.importedByKey.get(key);
  const knownCompletedAt = entry.item.completedAt ?? parseIsoMs(matchedImported?.completedAt);
  if (knownCompletedAt !== null && context.nowMs - knownCompletedAt < MIN_UNUSED_AGE_MS) {
    return null;
  }
  return {
    client: entry.client,
    item: entry.item,
    module,
    sourcePath: context.sourcePath,
    baseRoot: context.baseRoot,
    matchedImported,
    importedIds: context.importedIdsByKey.get(key) ?? [],
    knownCompletedAt,
  };
}

function partitionClientItems(options: {
  readonly queried: readonly QueriedClient[];
  readonly queuedKeys: ReadonlySet<string>;
  readonly importedByKey: ReadonlyMap<string, DownloadRow>;
  readonly importedIdsByKey: ReadonlyMap<string, readonly number[]>;
  readonly nowMs: number;
}): {
  readonly candidates: readonly CandidateClientItem[];
  readonly allClientPaths: readonly string[];
  readonly looseSavePaths: readonly string[];
} {
  const { queried, queuedKeys, importedByKey, importedIdsByKey, nowMs } = options;
  const allClientPaths: string[] = [];
  const protectedPaths: string[] = [];
  const looseSavePaths: string[] = [];
  const prelim: CandidateClientItem[] = [];

  for (const { client, items, categories } of queried) {
    const localRoots = clientLocalRoots(client);
    for (const item of items) {
      const { sourcePath, baseRoot, savePath } = resolveClientItemPaths(client, localRoots, item);
      if (sourcePath !== null) {
        allClientPaths.push(sourcePath);
      } else if (savePath !== null) {
        looseSavePaths.push(savePath);
      }
      const candidate = toCandidate(
        { client, item, categories },
        { sourcePath, baseRoot, queuedKeys, importedByKey, importedIdsByKey, nowMs },
      );
      if (candidate === null) {
        if (sourcePath !== null) {
          protectedPaths.push(sourcePath);
        }
      } else {
        prelim.push(candidate);
      }
    }
  }
  const protectedIndex = createPathOverlapIndex(protectedPaths);
  const candidates = prelim.filter((candidate) => !protectedIndex.overlaps(candidate.sourcePath));
  return { candidates, allClientPaths, looseSavePaths };
}

function classifyClientCandidate(
  candidate: CandidateClientItem,
  usedFileCount: number,
  liveSourceDownloads: ReadonlySet<number>,
): UnusedReason {
  if (usedFileCount > 0) {
    return "partly_used";
  }
  if (candidate.importedIds.some((id) => liveSourceDownloads.has(id))) {
    return "library_copy";
  }
  return "unused";
}

async function inspectClientCandidates(options: {
  readonly candidates: readonly CandidateClientItem[];
  readonly libraryIndex: LibraryFileIndex;
  readonly nowMs: number;
}): Promise<readonly InspectedEntry[]> {
  const { candidates, libraryIndex, nowMs } = options;
  const results: InspectedEntry[] = [];

  await forEachLimited(candidates, FS_CONCURRENCY, async (candidate) => {
    const inspection = await inspectDownloadPath({
      baseRoot: candidate.baseRoot,
      targetPath: candidate.sourcePath,
      module: candidate.module,
      inodes: libraryIndex.inodes,
      mediaFileAncestors: libraryIndex.mediaFileAncestors,
    });
    if (inspection.status !== "ok") {
      return;
    }
    const completedAt = candidate.knownCompletedAt ?? inspection.newestMtimeMs;
    if (
      nowMs - completedAt < MIN_UNUSED_AGE_MS ||
      (inspection.usedFileCount > 0 && inspection.unusedMediaCount === 0)
    ) {
      return;
    }
    const reason = classifyClientCandidate(candidate, inspection.usedFileCount, libraryIndex.liveSourceDownloads);
    const identity = {
      kind: "client" as const,
      clientId: candidate.client.id,
      externalId: candidate.item.id,
      path: candidate.sourcePath,
    };
    results.push({
      unusedInodes: inspection.unusedInodes,
      entry: {
        ...identity,
        key: unusedEntryKey(identity),
        reason,
        module: candidate.module,
        name: candidate.item.name || path.basename(candidate.sourcePath),
        baseRoot: candidate.baseRoot,
        size: inspection.size,
        reclaimableSize: inspection.reclaimableSize,
        completedAt,
        ageFromDisk: candidate.knownCompletedAt === null,
        category: candidate.item.category.trim(),
        ratio: candidate.item.ratio ?? null,
        clientName: candidate.client.name,
        downloadId: candidate.matchedImported?.id ?? null,
        usedFileCount: inspection.usedFileCount,
        inPlaceUsed: inspection.inPlaceUsed,
        usedTitles: inspection.usedTitles,
      },
    });
  });

  return results;
}

async function inspectLeftoverFolders(options: {
  readonly folders: readonly CategoryFolder[];
  readonly claimedPaths: readonly string[];
  readonly libraryIndex: LibraryFileIndex;
  readonly nowMs: number;
}): Promise<readonly InspectedEntry[]> {
  const claimedIndex = createPathOverlapIndex(options.claimedPaths);
  const libraryOverlapIndex = createPathOverlapIndex(options.libraryIndex.libraryRoots);
  const candidates = await collectUnclaimedChildren(options.folders, {
    claimedIndex,
    libraryIndex: libraryOverlapIndex,
  });
  const results: InspectedEntry[] = [];
  await forEachLimited(candidates, FS_CONCURRENCY, async (candidate) => {
    const inspection = await inspectDownloadPath({
      baseRoot: candidate.baseRoot,
      targetPath: candidate.full,
      module: candidate.module,
      inodes: options.libraryIndex.inodes,
      mediaFileAncestors: options.libraryIndex.mediaFileAncestors,
    });
    if (
      inspection.status !== "ok" ||
      options.nowMs - inspection.newestMtimeMs < MIN_UNUSED_AGE_MS ||
      (inspection.usedFileCount > 0 && inspection.unusedMediaCount === 0)
    ) {
      return;
    }
    const identity = { kind: "leftover" as const, clientId: null, externalId: null, path: candidate.full };
    results.push({
      unusedInodes: inspection.unusedInodes,
      entry: {
        ...identity,
        key: unusedEntryKey(identity),
        reason: inspection.usedFileCount > 0 ? "partly_used" : "leftover",
        module: candidate.module,
        name: candidate.name,
        baseRoot: candidate.baseRoot,
        size: inspection.size,
        reclaimableSize: inspection.reclaimableSize,
        completedAt: inspection.newestMtimeMs,
        ageFromDisk: true,
        category: candidate.category,
        ratio: null,
        clientName: null,
        downloadId: null,
        usedFileCount: inspection.usedFileCount,
        inPlaceUsed: inspection.inPlaceUsed,
        usedTitles: inspection.usedTitles,
      },
    });
  });
  return results;
}

function deduplicatedReclaimableSize(items: readonly InspectedEntry[]): number {
  const seen = new Set<string>();
  let total = 0;
  for (const item of items) {
    for (const [inode, bytes] of item.unusedInodes) {
      if (!seen.has(inode)) {
        seen.add(inode);
        total += bytes;
      }
    }
  }
  return total;
}

function emptyReport(absentLibraryFolders: readonly AbsentFolder[], hasClients: boolean): UnusedDownloadsReport {
  return {
    entries: [],
    keptEntries: [],
    totalSize: 0,
    absentLibraryFolders,
    unreachableClients: [],
    leftoversSkipped: false,
    hasClients,
  };
}

function sortUnusedEntries(items: readonly InspectedEntry[]): readonly UnusedDownloadEntry[] {
  return items
    .map((item) => item.entry)
    .toSorted((a, b) => b.reclaimableSize - a.reclaimableSize || b.size - a.size || a.name.localeCompare(b.name));
}

function isCandidateSafe(
  candidate: CandidateClientItem,
  guards: {
    readonly protectedContainers: ReadonlySet<string>;
    readonly specificQueuedIndex: ReturnType<typeof createPathOverlapIndex>;
    readonly realBases: ReadonlyMap<string, string | null>;
  },
): boolean {
  if (
    guards.protectedContainers.has(candidate.sourcePath) ||
    guards.specificQueuedIndex.overlaps(candidate.sourcePath)
  ) {
    return false;
  }
  const realBase = guards.realBases.get(candidate.baseRoot) ?? null;
  if (realBase === null) {
    return true;
  }
  const realSource = path.resolve(realBase, path.relative(candidate.baseRoot, candidate.sourcePath));
  return !guards.protectedContainers.has(realSource);
}

async function buildUnusedReport(options: {
  readonly deps: UnusedDownloadsDeps;
  readonly allClients: readonly DownloadClientRow[];
  readonly queried: readonly QueriedClient[];
  readonly unreachable: readonly UnreachableClient[];
  readonly maps: DownloadMaps;
  readonly libraryIndex: LibraryFileIndex;
  readonly nowMs: number;
}): Promise<UnusedDownloadsReport> {
  const { deps, allClients, queried, unreachable, maps, libraryIndex, nowMs } = options;
  const { candidates, allClientPaths, looseSavePaths } = partitionClientItems({
    queried,
    queuedKeys: maps.queuedKeys,
    importedByKey: maps.importedByKey,
    importedIdsByKey: maps.importedIdsByKey,
    nowMs,
  });
  const effectiveLoosePaths = [...looseSavePaths, ...maps.disabledQueuedPaths];
  const { categoryFolders, containerFolders } = collectFoldersAndContainers({
    allClients,
    queried,
    activeModules: deps.activeModules,
    libraryRoots: libraryIndex.libraryRoots,
    looseSavePaths: effectiveLoosePaths,
  });
  const specificQueuedPaths = maps.queuedPaths.filter((p) => !containerFolders.has(p));
  const specificQueuedIndex = createPathOverlapIndex(specificQueuedPaths);
  const protectedContainers = pathAndAncestors([
    ...containerFolders,
    ...libraryIndex.libraryRoots,
    ...effectiveLoosePaths,
  ]);
  const realBases = await resolveRealBaseRoots(candidates.map((candidate) => candidate.baseRoot));
  const safeCandidates = candidates.filter((candidate) =>
    isCandidateSafe(candidate, { protectedContainers, specificQueuedIndex, realBases }),
  );
  const clientResults = await inspectClientCandidates({ candidates: safeCandidates, libraryIndex, nowMs });

  const leftoversSkipped = unreachable.length > 0;
  const leftoverResults = leftoversSkipped
    ? []
    : await inspectLeftoverFolders({
        folders: categoryFolders,
        claimedPaths: [...allClientPaths, ...specificQueuedPaths, ...effectiveLoosePaths],
        libraryIndex,
        nowMs,
      });

  const all = [...clientResults, ...leftoverResults];
  const keptKeys = readKeptUnusedKeys(deps.db);
  const active = all.filter((item) => !keptKeys.has(item.entry.key));
  const kept = all.filter((item) => keptKeys.has(item.entry.key));
  return {
    entries: sortUnusedEntries(active),
    keptEntries: sortUnusedEntries(kept),
    totalSize: deduplicatedReclaimableSize(active),
    absentLibraryFolders: [],
    unreachableClients: unreachable,
    leftoversSkipped,
    hasClients: true,
  };
}

/**
 * Scans unused downloads and also returns the cached logged-in client adapters, full client item lists,
 * and library index so batch deletion can reuse them without repeating logins or full library scans.
 */
export async function scanUnusedDownloads(deps: UnusedDownloadsDeps): Promise<UnusedDownloadsScan> {
  const nowMs = (deps.now ?? Date.now)();
  const allClients = deps.downloads.listDownloadClients();
  const enabledClients = allClients.filter((client) => client.enabled);

  if (enabledClients.length === 0) {
    const mediaWatermark = readMediaFilesWatermark(deps.db);
    const libraryIndex = await indexLibraryFiles(deps.db, deps.library, deps.activeModules);
    return {
      report: emptyReport(libraryIndex.absentLibraryFolders, false),
      queried: [],
      adapters: new Map(),
      libraryIndex,
      mediaWatermark,
    };
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  const adapterFor =
    deps.adapterFor ?? ((client: DownloadClientRow): DownloadClient => createClientAdapter(client, { timeoutMs }));
  const { queried, unreachable, adapters } = await queryClients(enabledClients, {
    activeModules: deps.activeModules,
    adapterFor,
  });

  // Read `downloads`, `media_files` watermark, and `media_files` back-to-back with no await in between,
  // so a download imported during `queryClients` cannot leave the queue without appearing in the library index.
  const maps = collectDownloadMaps(deps.downloads, allClients);
  const mediaWatermark = readMediaFilesWatermark(deps.db);
  const libraryIndex = await indexLibraryFiles(deps.db, deps.library, deps.activeModules);
  if (libraryIndex.absentLibraryFolders.length > 0) {
    return {
      report: emptyReport(libraryIndex.absentLibraryFolders, true),
      queried,
      adapters,
      libraryIndex,
      mediaWatermark,
    };
  }
  const report = await buildUnusedReport({ deps, allClients, queried, unreachable, maps, libraryIndex, nowMs });
  return { report, queried, adapters, libraryIndex, mediaWatermark };
}

/**
 * Lists completed downloads and leftover folders in Cevarr's categories that the library does not use,
 * enforcing Rules 1–8 of #169 without performing any deletion.
 */
export async function listUnusedDownloads(deps: UnusedDownloadsDeps): Promise<UnusedDownloadsReport> {
  const { report } = await scanUnusedDownloads(deps);
  return report;
}
