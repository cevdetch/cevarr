import type { Database } from "bun:sqlite";
import type { Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isLibraryModule, LIBRARY_MODULES } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { AbsentFolder } from "../library/gone-files";
import type { LibraryRepository } from "../library/repository";
import { forEachLimited } from "../limited";
import { isBelow } from "../media-servers/paths";
import { pathAndAncestors } from "./unused-paths";

/** Files stat'd side by side so 1,000 downloads stay gentle on slow disks and never block the event loop. */
export const FS_CONCURRENCY = 8;

export interface LibraryFileUsage {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
}

export interface LibraryRootProbe {
  readonly rootPath: string;
  readonly samplePaths: readonly string[];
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
  /** Lightweight per-root probes to verify library disks stay mounted during a delete batch. */
  readonly rootProbes: readonly LibraryRootProbe[];
}

interface MediaFileDbRow {
  readonly id: number;
  readonly itemId: number;
  readonly path: string;
  readonly sourceDownloadId: number | null;
  readonly module: string;
  readonly title: string;
}

export function inodeKey(stats: Stats): string {
  return `${String(stats.dev)}:${String(stats.ino)}`;
}

export function isMissingError(error: unknown): boolean {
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

/** Fast SQLite fingerprint of `media_files` to detect imports or deletions without re-stat'ing the library. */
export function readMediaFilesWatermark(db: Readonly<Database>): string {
  const row = db
    .query<
      { readonly count: number; readonly maxId: number; readonly sumId: number; readonly maxImported: string },
      []
    >(
      "SELECT COUNT(*) AS count, COALESCE(MAX(id), 0) AS maxId, COALESCE(SUM(id), 0) AS sumId, COALESCE(MAX(imported_at), '') AS maxImported FROM media_files",
    )
    .get();
  return `${String(row?.count ?? 0)}:${String(row?.maxId ?? 0)}:${String(row?.sumId ?? 0)}:${row?.maxImported ?? ""}`;
}

function buildRootProbes(
  roots: readonly { readonly module: LibraryModule; readonly path: string }[],
  rows: readonly MediaFileDbRow[],
  absentIds: ReadonlySet<number>,
): readonly LibraryRootProbe[] {
  const { byRoot } = groupRowsByRoot(roots, rows, new Set());
  const probes: LibraryRootProbe[] = [];
  for (const [rootPath, { files }] of byRoot) {
    const samplePaths: string[] = [];
    const seenItems = new Set<number>();
    for (const file of files) {
      if (absentIds.has(file.id) || seenItems.has(file.itemId)) {
        continue;
      }
      seenItems.add(file.itemId);
      samplePaths.push(file.path);
      if (samplePaths.length >= 2) {
        break;
      }
    }
    if (samplePaths.length > 0) {
      probes.push({ rootPath, samplePaths });
    }
  }
  return probes;
}

/** Verifies sampled active library roots remain populated and readable without re-scanning every media file. */
export async function areActiveLibraryRootsHealthy(probes: readonly LibraryRootProbe[]): Promise<boolean> {
  for (const probe of probes) {
    // eslint-disable-next-line eslint/no-await-in-loop -- checks at most a few configured root folders
    if (!(await folderHasContent(probe.rootPath))) {
      return false;
    }
    for (const samplePath of probe.samplePaths) {
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- checks up to two sample files per root
        const info = await stat(samplePath);
        if (!info.isFile()) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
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
  const rootProbes = buildRootProbes(activeRoots, activeRows, new Set([...goneIds, ...unreadableIds]));
  return {
    inodes,
    liveSourceDownloads,
    absentLibraryFolders,
    libraryRoots: [...libraryRoots],
    mediaFileAncestors: pathAndAncestors(mediaFilePaths),
    rootProbes,
  };
}
