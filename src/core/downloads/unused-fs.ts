import type { Database } from "bun:sqlite";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { access, lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isAudioName, isSampleName } from "../import/audio/collect";
import { AUDIOBOOK_EXTENSIONS } from "../import/books/audiobook";
import { EBOOK_EXTENSIONS } from "../import/books/ebook";
import { isLibraryModule, LIBRARY_MODULES } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { AbsentFolder } from "../library/gone-files";
import type { LibraryRepository } from "../library/repository";
import { VIDEOS } from "../library/scan/files";
import { forEachLimited } from "../limited";
import { isBelow } from "../media-servers/paths";
import { isPathWithin, pathAndAncestors } from "./unused-paths";
import type { CategoryFolder, PathOverlapIndex } from "./unused-paths";

/** Files stat'd side by side so 1,000 downloads stay gentle on slow disks and never block the event loop. */
export const FS_CONCURRENCY = 8;

export interface LibraryFileUsage {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
}

export interface LibraryFileIndex {
  /** Maps `dev:ino` of every readable library media file to the library titles using it. */
  readonly inodes: ReadonlyMap<string, readonly LibraryFileUsage[]>;
  /** `source_download_id` values that still have at least one readable library file on disk. */
  readonly liveSourceDownloads: ReadonlySet<number>;
  /** Library root folders that look absent or unreadable right now (Rule 6). */
  readonly absentLibraryFolders: readonly AbsentFolder[];
  /** Normalized paths of all configured library root folders. */
  readonly libraryRoots: readonly string[];
  /** Every live library media file path (and resolved realpath) plus all ancestor directories. */
  readonly mediaFileAncestors: ReadonlySet<string>;
}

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

interface MediaFileDbRow {
  readonly id: number;
  readonly itemId: number;
  readonly path: string;
  readonly sourceDownloadId: number | null;
  readonly module: string;
  readonly title: string;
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

function inodeKey(stats: Stats): string {
  return `${String(stats.dev)}:${String(stats.ino)}`;
}

function isMissingError(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function folderHasContent(folder: string): Promise<boolean> {
  try {
    const entries = await readdir(folder);
    return entries.length > 0;
  } catch {
    return false;
  }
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

function recordInode(inodes: Map<string, LibraryFileUsage[]>, key: string, usage: LibraryFileUsage): void {
  const list = inodes.get(key);
  if (list === undefined) {
    inodes.set(key, [usage]);
  } else {
    list.push(usage);
  }
}

function groupRowsByRoot(
  roots: readonly { readonly module: LibraryModule; readonly path: string }[],
  rows: readonly MediaFileDbRow[],
  unreadableIds: ReadonlySet<number>,
): {
  readonly byRoot: ReadonlyMap<string, { readonly module: LibraryModule; readonly files: MediaFileDbRow[] }>;
  readonly orphanUnreadable: readonly AbsentFolder[];
} {
  const sortedRoots = [...roots].toSorted((a, b) => b.path.length - a.path.length);
  const byRoot = new Map<string, { readonly module: LibraryModule; readonly files: MediaFileDbRow[] }>();
  const orphanMap = new Map<string, AbsentFolder>();
  for (const row of rows) {
    const normalized = path.resolve(row.path);
    const owner = sortedRoots.find((root) => isBelow(root.path, normalized));
    if (owner !== undefined) {
      const group = byRoot.get(owner.path);
      if (group === undefined) {
        byRoot.set(owner.path, { module: owner.module, files: [row] });
      } else {
        group.files.push(row);
      }
      continue;
    }
    if (unreadableIds.has(row.id) && isLibraryModule(row.module)) {
      const dir = path.resolve(path.dirname(normalized));
      const existing = orphanMap.get(dir);
      orphanMap.set(dir, { module: row.module, path: dir, files: (existing?.files ?? 0) + 1 });
    }
  }
  return { byRoot, orphanUnreadable: [...orphanMap.values()] };
}

async function detectAbsentRoots(options: {
  readonly roots: readonly { readonly module: LibraryModule; readonly path: string }[];
  readonly rows: readonly MediaFileDbRow[];
  readonly goneIds: ReadonlySet<number>;
  readonly unreadableIds: ReadonlySet<number>;
}): Promise<readonly AbsentFolder[]> {
  const { roots, rows, goneIds, unreadableIds } = options;
  const { byRoot, orphanUnreadable } = groupRowsByRoot(roots, rows, unreadableIds);
  const found = new Map<string, AbsentFolder>(orphanUnreadable.map((folder) => [folder.path, folder]));

  for (const [rootPath, { module, files }] of byRoot) {
    if (files.some((file) => unreadableIds.has(file.id))) {
      found.set(rootPath, { module, path: rootPath, files: files.length });
      continue;
    }
    const gone = files.filter((file) => goneIds.has(file.id));
    if (gone.length === 0) {
      continue;
    }
    const titles = new Set(gone.map((file) => file.itemId));
    // eslint-disable-next-line eslint/no-await-in-loop -- checks each configured root folder once
    const populated = await folderHasContent(rootPath);
    if (!populated || (gone.length === files.length && titles.size > 1)) {
      found.set(rootPath, { module, path: rootPath, files: files.length });
    }
  }
  return [...found.values()].toSorted((a, b) => a.path.localeCompare(b.path));
}

/** Indexes every library file by `(dev, ino)` asynchronously without blocking other requests (Rules 2, 6). */
export async function indexLibraryFiles(
  db: Database,
  library: LibraryRepository,
  activeModules: readonly LibraryModule[],
): Promise<LibraryFileIndex> {
  const roots = LIBRARY_MODULES.flatMap((module) =>
    library.findRootFolders(module).map((folder) => ({ module, path: path.resolve(folder.path) })),
  );
  const rows = db
    .query<MediaFileDbRow, []>(
      `SELECT m.id, m.item_id AS itemId, m.path, m.source_download_id AS sourceDownloadId, i.module, i.title
       FROM media_files m
       JOIN items i ON i.id = m.item_id`,
    )
    .all();

  const inodes = new Map<string, LibraryFileUsage[]>();
  const liveSourceDownloads = new Set<number>();
  const goneIds = new Set<number>();
  const unreadableIds = new Set<number>();
  const mediaFilePaths: string[] = [];

  await forEachLimited(rows, FS_CONCURRENCY, async (row) => {
    try {
      const stats = await stat(row.path);
      if (!stats.isFile()) {
        return;
      }
      mediaFilePaths.push(path.resolve(row.path));
      const realMedia = await realpath(row.path).catch(() => null);
      if (realMedia !== null) {
        mediaFilePaths.push(path.resolve(realMedia));
      }
      if (isLibraryModule(row.module)) {
        recordInode(inodes, inodeKey(stats), { itemId: row.itemId, module: row.module, title: row.title });
      }
      if (row.sourceDownloadId !== null) {
        liveSourceDownloads.add(row.sourceDownloadId);
      }
    } catch (error) {
      if (isMissingError(error)) {
        goneIds.add(row.id);
      } else {
        unreadableIds.add(row.id);
      }
    }
  });

  // Only active modules can lock out `/queue/unused` when unmounted; mounted files of disabled modules stay protected above.
  const activeSet = new Set<string>(activeModules);
  const activeRoots = roots.filter((root) => activeSet.has(root.module));
  const activeRows = rows.filter((row) => activeSet.has(row.module));
  const absentLibraryFolders = await detectAbsentRoots({
    roots: activeRoots,
    rows: activeRows,
    goneIds,
    unreadableIds,
  });
  const libraryRoots = new Set<string>();
  for (const root of roots) {
    libraryRoots.add(root.path);
    // eslint-disable-next-line eslint/no-await-in-loop -- resolves each configured library root once (README symlink layout)
    const resolved = await realpath(root.path).catch(() => null);
    if (resolved !== null) {
      libraryRoots.add(path.resolve(resolved));
    }
  }
  return {
    inodes,
    liveSourceDownloads,
    absentLibraryFolders,
    libraryRoots: [...libraryRoots],
    mediaFileAncestors: pathAndAncestors(mediaFilePaths),
  };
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
