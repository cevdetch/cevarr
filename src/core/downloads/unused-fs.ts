import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { access, lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { isAudioName, isSampleName } from "../import/audio/collect";
import { AUDIOBOOK_EXTENSIONS } from "../import/books/audiobook";
import { EBOOK_EXTENSIONS } from "../import/books/ebook";
import type { LibraryModule } from "../libraries";
import { VIDEOS } from "../library/scan/files";
import { isBelow } from "../media-servers/paths";
import { inodeKey, isMissingError } from "./unused-library";
import type { LibraryFileUsage } from "./unused-library";
import { isPathWithin } from "./unused-paths";
import type { CategoryFolder, PathOverlapIndex } from "./unused-paths";

export interface InspectedTitle {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
  readonly fileCount: number;
}

export type PathInspection =
  | { readonly status: "missing" }
  | { readonly status: "uncertain" }
  | {
      readonly status: "ok";
      readonly size: number;
      readonly reclaimableSize: number;
      readonly unusedInodes: ReadonlyMap<string, number>;
      readonly newestMtimeMs: number;
      readonly usedFileCount: number;
      readonly unusedMediaCount: number;
      readonly usedTitles: readonly InspectedTitle[];
      /** True when a library media file (or symlink target) sits at or inside `targetPath`. */
      readonly inPlaceUsed: boolean;
    };

export interface UnclaimedChild {
  readonly full: string;
  readonly baseRoot: string;
  readonly name: string;
  readonly category: string;
  readonly module: LibraryModule;
}

interface TreeScanState {
  size: number;
  reclaimableSize: number;
  newestMtimeMs: number;
  usedFileCount: number;
  unusedMediaCount: number;
  readonly seenInodes: Set<string>;
  readonly unusedInodes: Map<string, number>;
  readonly titles: Map<number, { readonly module: LibraryModule; readonly title: string; count: number }>;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Walks every path step from `baseRoot` down to `targetPath` with `lstat` so symlinks
 * anywhere along the path (not just the final name) are rejected (Rule 8).
 */
export async function statWithoutSymlinks(
  baseRoot: string,
  targetPath: string,
): Promise<{ readonly status: "ok"; readonly stats: Stats } | { readonly status: "missing" | "uncertain" }> {
  if (!isPathWithin(baseRoot, targetPath)) {
    return { status: "uncertain" };
  }
  const relative = path.relative(baseRoot, targetPath);
  const parts = relative === "" ? [] : relative.split(path.sep);
  let current = baseRoot;
  let lastStats: Stats;
  try {
    lastStats = await lstat(current);
  } catch (error) {
    return isMissingError(error) ? { status: "missing" } : { status: "uncertain" };
  }
  if (lastStats.isSymbolicLink()) {
    return { status: "uncertain" };
  }
  for (const part of parts) {
    current = path.join(current, part);
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- checks each step sequentially for symlinks
      lastStats = await lstat(current);
    } catch (error) {
      return isMissingError(error) ? { status: "missing" } : { status: "uncertain" };
    }
    if (lastStats.isSymbolicLink()) {
      return { status: "uncertain" };
    }
  }
  return { status: "ok", stats: lastStats };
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
 * Never removes `baseRoot`, any container/library root (or ancestor), or any folder holding a live library file.
 */
export async function removeTreeWithoutFollowingSymlinks(options: {
  readonly baseRoot: string;
  readonly targetPath: string;
  readonly protectedContainers: ReadonlySet<string>;
  readonly mediaFileAncestors?: ReadonlySet<string>;
}): Promise<void> {
  const { baseRoot, targetPath, protectedContainers, mediaFileAncestors } = options;
  if (!path.isAbsolute(baseRoot) || !path.isAbsolute(targetPath) || !isBelow(baseRoot, targetPath)) {
    throw new Error("Refused to delete a path outside the download folder.");
  }
  if (protectedContainers.has(targetPath) || mediaFileAncestors?.has(targetPath) === true) {
    throw new Error("Refused to delete a protected or library-used folder.");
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
    mediaFileAncestors?.has(realTarget) === true
  ) {
    throw new Error("Refused to delete a path overlapping a library file or protected folder.");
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

/** Whether a file inside a download holds importable media (video, audio, or book) rather than metadata or samples. */
function isDownloadMediaFile(relativePath: string, module: LibraryModule | null): boolean {
  const base = path.basename(relativePath);
  const segments = relativePath.split(path.sep);
  // The first segment of a folder download is the torrent's own folder name, which may start with "Sample.".
  const inner = segments.length > 1 ? segments.slice(1) : segments;
  if (inner.some((segment) => segment.startsWith(".") || isSampleName(segment))) {
    return false;
  }
  if (VIDEOS.isWanted(base)) {
    return !VIDEOS.isExtra(relativePath);
  }
  const ext = path.extname(base).slice(1).toLowerCase();
  if (isAudioName(base) || AUDIOBOOK_EXTENSIONS.has(ext)) {
    return true;
  }
  if (EBOOK_EXTENSIONS.has(ext)) {
    return ext !== "pdf" || module === "ebooks";
  }
  return false;
}

function recordFileInTree(
  state: TreeScanState,
  input: {
    readonly stats: Stats;
    readonly relativePath: string;
    readonly module: LibraryModule | null;
    readonly inodes: ReadonlyMap<string, readonly LibraryFileUsage[]>;
  },
): void {
  const { stats, relativePath, module, inodes } = input;
  const key = inodeKey(stats);
  if (!state.seenInodes.has(key)) {
    state.seenInodes.add(key);
    state.size += stats.size;
  }
  if (stats.mtimeMs > state.newestMtimeMs) {
    state.newestMtimeMs = stats.mtimeMs;
  }
  const usages = inodes.get(key);
  if (usages !== undefined && usages.length > 0) {
    state.usedFileCount += 1;
    const seenItems = new Set<number>();
    for (const usage of usages) {
      if (seenItems.has(usage.itemId)) {
        continue;
      }
      seenItems.add(usage.itemId);
      const existing = state.titles.get(usage.itemId);
      if (existing === undefined) {
        state.titles.set(usage.itemId, { module: usage.module, title: usage.title, count: 1 });
      } else {
        existing.count += 1;
      }
    }
    return;
  }
  if (!state.unusedInodes.has(key)) {
    state.unusedInodes.set(key, stats.size);
    state.reclaimableSize += stats.size;
  }
  if (isDownloadMediaFile(relativePath, module)) {
    state.unusedMediaCount += 1;
  }
}

async function inspectDirectory(
  state: TreeScanState,
  options: {
    readonly rootPath: string;
    readonly module: LibraryModule | null;
    readonly inodes: ReadonlyMap<string, readonly LibraryFileUsage[]>;
  },
): Promise<boolean> {
  const queue: { readonly full: string; readonly rel: string }[] = [
    { full: options.rootPath, rel: path.basename(options.rootPath) },
  ];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    let entries;
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- walks directory tree asynchronously
      entries = await readdir(current.full, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const childFull = path.join(current.full, entry.name);
      const childRel = path.join(current.rel, entry.name);
      let childStats: Stats;
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- lstat avoids following symlinks
        childStats = await lstat(childFull);
      } catch {
        return false;
      }
      if (childStats.isSymbolicLink()) {
        continue;
      }
      if (childStats.mtimeMs > state.newestMtimeMs) {
        state.newestMtimeMs = childStats.mtimeMs;
      }
      if (childStats.isDirectory()) {
        queue.push({ full: childFull, rel: childRel });
      } else if (childStats.isFile()) {
        // eslint-disable-next-line eslint/no-await-in-loop -- verifies read access on each regular file (Rule 2)
        if (!(await isReadableFile(childFull))) {
          return false;
        }
        recordFileInTree(state, {
          stats: childStats,
          relativePath: childRel,
          module: options.module,
          inodes: options.inodes,
        });
      }
    }
  }
  return true;
}

/**
 * Inspects a download file or folder without following symlinks anywhere below `baseRoot` (Rule 8).
 * Any unreadable entry or symlink segment counts as uncertain/used (Rule 2).
 */
export async function inspectDownloadPath(options: {
  readonly baseRoot: string;
  readonly targetPath: string;
  readonly module: LibraryModule | null;
  readonly inodes: ReadonlyMap<string, readonly LibraryFileUsage[]>;
  readonly mediaFileAncestors?: ReadonlySet<string>;
}): Promise<PathInspection> {
  const { baseRoot, targetPath, module, inodes, mediaFileAncestors } = options;
  const checked = await statWithoutSymlinks(baseRoot, targetPath);
  if (checked.status !== "ok") {
    return checked;
  }
  const { stats: rootStats } = checked;
  const realTarget = await realpath(targetPath).catch(() => null);
  if (realTarget === null) {
    return { status: "uncertain" };
  }
  const inPlaceUsed =
    mediaFileAncestors !== undefined &&
    (mediaFileAncestors.has(targetPath) || mediaFileAncestors.has(path.resolve(realTarget)));

  const state: TreeScanState = {
    size: 0,
    reclaimableSize: 0,
    newestMtimeMs: rootStats.mtimeMs,
    usedFileCount: 0,
    unusedMediaCount: 0,
    seenInodes: new Set(),
    unusedInodes: new Map(),
    titles: new Map(),
  };

  if (rootStats.isFile()) {
    if (!(await isReadableFile(targetPath))) {
      return { status: "uncertain" };
    }
    recordFileInTree(state, { stats: rootStats, relativePath: path.basename(targetPath), module, inodes });
  } else if (rootStats.isDirectory()) {
    const ok = await inspectDirectory(state, { rootPath: targetPath, module, inodes });
    if (!ok) {
      return { status: "uncertain" };
    }
  } else {
    return { status: "uncertain" };
  }

  const usedTitles: InspectedTitle[] = [...state.titles.entries()]
    .map(([itemId, info]) => ({ itemId, module: info.module, title: info.title, fileCount: info.count }))
    .toSorted((a, b) => a.title.localeCompare(b.title));

  return {
    status: "ok",
    size: state.size,
    reclaimableSize: state.reclaimableSize,
    unusedInodes: state.unusedInodes,
    newestMtimeMs: state.newestMtimeMs,
    usedFileCount: state.usedFileCount,
    unusedMediaCount: state.unusedMediaCount,
    usedTitles,
    inPlaceUsed,
  };
}

/** Resolves each unique root path once via `realpath` so parent symlinks match resolved library roots. */
export async function resolveRealBaseRoots(roots: Iterable<string>): Promise<ReadonlyMap<string, string | null>> {
  const map = new Map<string, string | null>();
  for (const root of new Set(roots)) {
    // eslint-disable-next-line eslint/no-await-in-loop -- resolves each unique download root once
    const resolved = await realpath(root).catch(() => null);
    map.set(root, resolved === null ? null : path.resolve(resolved));
  }
  return map;
}

/** Lists direct non-symlink, non-dotfile children of Cevarr category folders not claimed by any client or queue entry. */
export async function collectUnclaimedChildren(
  folders: readonly CategoryFolder[],
  indexes: { readonly claimedIndex: PathOverlapIndex; readonly libraryIndex: PathOverlapIndex },
): Promise<readonly UnclaimedChild[]> {
  const children: UnclaimedChild[] = [];
  for (const folder of folders) {
    // eslint-disable-next-line eslint/no-await-in-loop -- verifies no symlink segments along category folder path
    const checked = await statWithoutSymlinks(folder.baseRoot, folder.dir);
    if (checked.status !== "ok" || !checked.stats.isDirectory()) {
      continue;
    }
    // eslint-disable-next-line eslint/no-await-in-loop -- resolves parent symlinks above baseRoot before comparing to library roots
    const realDir = await realpath(folder.dir).catch(() => null);
    if (realDir === null || indexes.libraryIndex.overlaps(path.resolve(realDir))) {
      continue;
    }
    let entries;
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- lists direct children of each category root
      entries = await readdir(folder.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) {
        continue;
      }
      const full = path.resolve(folder.dir, entry.name);
      if (!indexes.claimedIndex.overlaps(full)) {
        children.push({
          full,
          baseRoot: folder.baseRoot,
          name: entry.name,
          category: folder.category,
          module: folder.module,
        });
      }
    }
  }
  return children;
}
