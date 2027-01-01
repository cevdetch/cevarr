import path from "node:path";
import type { LibraryModule } from "../libraries";
import { isBelow } from "../media-servers/paths";
import type { ClientItem } from "./client";
import { QUEUE_STATUSES } from "./queue-statuses";
import { categoryFor, mapRemotePath, torrentSourcePath } from "./service";
import type { DownloadClientRow, DownloadRepository, DownloadRow } from "./types";

export interface PathOverlapIndex {
  /** Whether `candidate` equals, is below, or contains any indexed path (O(depth)). */
  readonly overlaps: (candidate: string) => boolean;
}

export interface CategoryFolder {
  readonly dir: string;
  readonly baseRoot: string;
  readonly category: string;
  readonly module: LibraryModule;
}

export interface QueriedClient {
  readonly client: DownloadClientRow;
  readonly items: readonly ClientItem[];
  readonly categories: ReadonlyMap<string, LibraryModule>;
}

export function downloadKey(downloadClientId: number, clientId: string): string {
  return `${String(downloadClientId)}:${clientId.toLowerCase()}`;
}

export function parseIsoMs(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isPathWithin(root: string, target: string): boolean {
  return target === root || isBelow(root, target);
}

/** Collects every path and all of its ancestor directories into one set for O(1) ancestor membership checks. */
export function pathAndAncestors(paths: Iterable<string>): ReadonlySet<string> {
  const result = new Set<string>();
  for (const raw of paths) {
    for (let current = raw; !result.has(current);) {
      result.add(current);
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return result;
}

/** Builds an O(depth) overlap index over normalized paths (replaces O(n^2) scans). */
export function createPathOverlapIndex(paths: readonly string[]): PathOverlapIndex {
  const exact = new Set<string>();
  const ancestors = new Set<string>();
  for (const raw of paths) {
    exact.add(raw);
    const firstParent = path.dirname(raw);
    if (firstParent === raw) {
      continue;
    }
    for (let dir = firstParent; !ancestors.has(dir);) {
      ancestors.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return {
    overlaps(candidate: string): boolean {
      if (exact.has(candidate) || ancestors.has(candidate)) {
        return true;
      }
      for (let dir = path.dirname(candidate); ;) {
        if (exact.has(dir)) {
          return true;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
          return false;
        }
        dir = parent;
      }
    },
  };
}

export function clientLocalRoots(client: DownloadClientRow): readonly string[] {
  const roots = new Set<string>();
  for (const mapping of client.pathMapping) {
    const local = mapping.local.trim();
    if (local !== "" && path.isAbsolute(local)) {
      roots.add(path.resolve(local));
    }
  }
  return [...roots].toSorted((a, b) => b.length - a.length);
}

/**
 * Finds the deepest configured local mapping root containing `localPath`.
 * When the client has path mappings, paths outside them return null (Rule 8).
 */
function matchingLocalRoot(localRoots: readonly string[], localPath: string, fallbackRoot: string): string | null {
  if (localRoots.length === 0) {
    return fallbackRoot;
  }
  return localRoots.find((root) => isPathWithin(root, localPath)) ?? null;
}

/** Resolves a stored `downloads.save_path` without double-prefixing paths already under a local root. */
export function localStoredSavePath(client: DownloadClientRow, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    return null;
  }
  const localRoots = clientLocalRoots(client);
  if (path.isAbsolute(trimmed)) {
    const normalized = path.resolve(trimmed);
    if (localRoots.some((root) => isPathWithin(root, normalized))) {
      return normalized;
    }
  }
  const mapped = mapRemotePath(client.pathMapping, trimmed);
  return path.isAbsolute(mapped) ? path.resolve(mapped) : null;
}

export function cevarrCategoriesFor(
  client: DownloadClientRow,
  activeModules: readonly LibraryModule[],
): ReadonlyMap<string, LibraryModule> {
  const categories = new Map<string, LibraryModule>();
  for (const module of activeModules) {
    const category = categoryFor(client, module).trim().toLowerCase();
    if (category !== "" && !categories.has(category)) {
      categories.set(category, module);
    }
  }
  return categories;
}

function isSafeCategoryName(category: string): boolean {
  return (
    category !== "" && category !== "." && category !== ".." && !category.includes("/") && !category.includes("\\")
  );
}

/** Collects configured download roots and safe category folders for every client. */
function clientContainerFolders(
  allClients: readonly DownloadClientRow[],
  activeModules: readonly LibraryModule[],
): Set<string> {
  const containers = new Set<string>();
  for (const client of allClients) {
    for (const root of clientLocalRoots(client)) {
      containers.add(root);
      for (const module of activeModules) {
        const category = categoryFor(client, module).trim();
        if (isSafeCategoryName(category)) {
          containers.add(path.resolve(root, category));
        }
      }
    }
  }
  return containers;
}

/** Collects configured download roots, safe category folders, library roots, and all ancestors. */
export function buildProtectedContainers(
  allClients: readonly DownloadClientRow[],
  activeModules: readonly LibraryModule[],
  libraryRoots: readonly string[],
): ReadonlySet<string> {
  const containers = clientContainerFolders(allClients, activeModules);
  for (const root of libraryRoots) {
    containers.add(root);
  }
  return pathAndAncestors(containers);
}

/** Whether `candidate` equals or lies beneath any folder in `roots` (O(depth)). */
function isAtOrBelow(roots: ReadonlySet<string>, candidate: string): boolean {
  if (roots.size === 0) {
    return false;
  }
  for (let current = candidate; ;) {
    if (roots.has(current)) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export function collectFoldersAndContainers(options: {
  readonly allClients: readonly DownloadClientRow[];
  readonly queried: readonly QueriedClient[];
  readonly activeModules: readonly LibraryModule[];
  readonly libraryRoots: readonly string[];
  readonly looseSavePaths: readonly string[];
}): { readonly categoryFolders: readonly CategoryFolder[]; readonly containerFolders: ReadonlySet<string> } {
  const { allClients, queried, activeModules, libraryRoots, looseSavePaths } = options;
  const libraryIndex = createPathOverlapIndex(libraryRoots);
  const looseSet = new Set(looseSavePaths);
  const folders = new Map<string, CategoryFolder>();
  const containerFolders = clientContainerFolders(allClients, activeModules);

  const registerCategory = (
    dir: string,
    baseRoot: string,
    info: { readonly category: string; readonly module: LibraryModule },
  ): void => {
    containerFolders.add(dir);
    if (libraryIndex.overlaps(dir) || isAtOrBelow(looseSet, dir) || folders.has(dir)) {
      return;
    }
    folders.set(dir, { dir, baseRoot, category: info.category, module: info.module });
  };

  for (const { client, items, categories } of queried) {
    const localRoots = clientLocalRoots(client);
    for (const module of activeModules) {
      const category = categoryFor(client, module).trim();
      if (!isSafeCategoryName(category)) {
        continue;
      }
      for (const root of localRoots) {
        registerCategory(path.resolve(root, category), root, { category, module });
      }
    }
    for (const item of items) {
      if (item.savePath.trim() === "") {
        continue;
      }
      const mappedSave = mapRemotePath(client.pathMapping, item.savePath.trim());
      if (!path.isAbsolute(mappedSave)) {
        continue;
      }
      const normalizedSave = path.resolve(mappedSave);
      containerFolders.add(normalizedSave);
      const catKey = item.category.trim().toLowerCase();
      const module = categories.get(catKey);
      const baseRoot = matchingLocalRoot(localRoots, normalizedSave, normalizedSave);
      if (module !== undefined && baseRoot !== null && path.basename(normalizedSave).toLowerCase() === catKey) {
        registerCategory(normalizedSave, baseRoot, { category: item.category.trim(), module });
      }
    }
  }
  return { categoryFolders: [...folders.values()], containerFolders };
}

export function resolveClientItemPaths(
  client: DownloadClientRow,
  localRoots: readonly string[],
  item: ClientItem,
): { readonly sourcePath: string | null; readonly baseRoot: string | null; readonly savePath: string | null } {
  const mappedSaveRaw = item.savePath.trim() === "" ? "" : mapRemotePath(client.pathMapping, item.savePath.trim());
  const savePath = mappedSaveRaw !== "" && path.isAbsolute(mappedSaveRaw) ? path.resolve(mappedSaveRaw) : null;
  if (savePath === null) {
    return { sourcePath: null, baseRoot: null, savePath: null };
  }
  const rawSource = torrentSourcePath(client.pathMapping, item);
  if (rawSource === null || !path.isAbsolute(rawSource)) {
    const allowedSave = matchingLocalRoot(localRoots, savePath, savePath) === null ? null : savePath;
    return { sourcePath: null, baseRoot: null, savePath: allowedSave };
  }
  const sourcePath = path.resolve(rawSource);
  // Require contentPath to remain strictly inside savePath (blocks `..` escapes).
  if (!isBelow(savePath, sourcePath)) {
    return { sourcePath: null, baseRoot: null, savePath: null };
  }
  const baseRoot = matchingLocalRoot(localRoots, sourcePath, savePath);
  if (baseRoot === null) {
    return { sourcePath: null, baseRoot: null, savePath: null };
  }
  if (sourcePath === baseRoot) {
    return { sourcePath: null, baseRoot: null, savePath: sourcePath };
  }
  return { sourcePath, baseRoot, savePath };
}

function isWithinClientRoots(client: DownloadClientRow, localPath: string): boolean {
  const localRoots = clientLocalRoots(client);
  return localRoots.length === 0 || localRoots.some((root) => isPathWithin(root, localPath));
}

export interface DownloadMaps {
  readonly queuedKeys: ReadonlySet<string>;
  readonly importedByKey: ReadonlyMap<string, DownloadRow>;
  readonly importedIdsByKey: ReadonlyMap<string, readonly number[]>;
  readonly queuedPaths: readonly string[];
  readonly disabledQueuedPaths: readonly string[];
}

/** Partitions database download rows into active queue protections and historical imports. */
export function collectDownloadMaps(
  downloads: DownloadRepository,
  allClients: readonly DownloadClientRow[],
): DownloadMaps {
  const clientsById = new Map(allClients.map((client) => [client.id, client]));
  const queuedKeys = new Set<string>();
  const importedByKey = new Map<string, DownloadRow>();
  const importedIdsByKey = new Map<string, number[]>();
  const queuedPaths: string[] = [];
  const disabledQueuedPaths: string[] = [];

  for (const row of downloads.listDownloads()) {
    const key = downloadKey(row.downloadClientId, row.clientId);
    // Exclude historical "failed" rows: a still-failed download in an answering client is already protected via state.
    if (QUEUE_STATUSES.has(row.status) && row.status !== "failed") {
      queuedKeys.add(key);
      const client = clientsById.get(row.downloadClientId);
      const localPath = client === undefined ? null : localStoredSavePath(client, row.savePath);
      if (localPath !== null) {
        queuedPaths.push(localPath);
        if (client !== undefined && !client.enabled && isWithinClientRoots(client, localPath)) {
          disabledQueuedPaths.push(localPath);
        }
      }
    } else if (row.status === "imported") {
      // Keep the newest imported row (highest id) regardless of query order, and retain all IDs for copy checks.
      const existing = importedByKey.get(key);
      if (existing === undefined || row.id > existing.id) {
        importedByKey.set(key, row);
      }
      const ids = importedIdsByKey.get(key);
      if (ids === undefined) {
        importedIdsByKey.set(key, [row.id]);
      } else {
        ids.push(row.id);
      }
    }
  }
  return { queuedKeys, importedByKey, importedIdsByKey, queuedPaths, disabledQueuedPaths };
}
