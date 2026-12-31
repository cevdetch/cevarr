import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";

/** Which files an import took, kept to tell later whether they were those of the torrent. */
export function rememberImportedFiles(db: Database, downloadId: number, files: readonly string[]): void {
  db.query("UPDATE downloads SET imported_from = ? WHERE id = ?").run(JSON.stringify(files), downloadId);
}

function parseImportedFiles(raw: string | undefined): readonly string[] {
  const files: unknown = JSON.parse(raw ?? "[]");
  return Array.isArray(files) ? files.filter((file): file is string => typeof file === "string") : [];
}

export function importedFiles(db: Database, downloadId: number): readonly string[] {
  const row = db
    .query<{ imported_from: string }, [number]>("SELECT imported_from FROM downloads WHERE id = ?")
    .get(downloadId);
  return parseImportedFiles(row?.imported_from);
}

/** Pre-indexed download source paths and single-link inodes, built once per rename request. */
export interface ImportedFileIndex {
  readonly paths: ReadonlySet<string>;
  readonly inodes: ReadonlySet<string>;
}

function statOf(file: string): Stats | null {
  return statSync(file, { throwIfNoEntry: false }) ?? null;
}

function inodeKey(stats: Stats): string {
  return `${String(stats.dev)}:${String(stats.ino)}`;
}

function isSameInode(left: Stats, right: Stats | null): boolean {
  return right !== null && left.ino === right.ino && left.dev === right.dev;
}

/** Collects and stats every recorded download source path once so rename checks stay linear. */
export function importedFileIndex(db: Database): ImportedFileIndex {
  const raw = db
    .query<{ imported_from: string }, []>("SELECT imported_from FROM downloads WHERE imported_from <> '[]'")
    .all()
    .flatMap(({ imported_from }) => parseImportedFiles(imported_from));
  const paths = new Set<string>();
  const inodes = new Set<string>();
  for (const source of new Set(raw)) {
    paths.add(path.resolve(source));
    const stats = statOf(source);
    // A hardlink counts twice; only a single-link file can be the same entry under another path.
    if (stats?.isFile() === true && stats.nlink === 1) {
      inodes.add(inodeKey(stats));
    }
  }
  return { paths, inodes };
}

/** Whether all files lie in a folder, or are that one file. */
export function areWithin(files: readonly string[], source: string): boolean {
  const root = path.resolve(source);
  return files.every((file) => {
    const resolved = path.resolve(file);
    return resolved === root || resolved.startsWith(`${root}/`);
  });
}

/**
 * Whether the library uses files of a torrent in place, so that deleting them
 * would empty the library. The same file can have another path there.
 */
export function libraryUses(
  db: Database,
  { itemId, source, files }: { readonly itemId: number; readonly source: string; readonly files: readonly string[] },
): boolean {
  const root = path.resolve(source);
  const inside = db
    .query("SELECT 1 FROM media_files WHERE path = ? OR substr(path, 1, ?) = ? LIMIT 1")
    .get(root, root.length + 1, `${root}/`);
  if (inside !== null) {
    return true;
  }
  const sources = files.flatMap((file) => statOf(file) ?? []);
  return db
    .query<{ path: string }, [number]>("SELECT path FROM media_files WHERE item_id = ?")
    .all(itemId)
    .some((row) => {
      const kept = statOf(row.path);
      // A hardlink counts twice; a file with one link is the same entry.
      return kept?.nlink === 1 && sources.some((one) => isSameInode(kept, one));
    });
}

/** Whether a library file is one of the recorded download source files used in place, rather than a copy or hardlink. */
export function isInPlaceFile(index: ImportedFileIndex, filePath: string): boolean {
  if (index.paths.size === 0) {
    return false;
  }
  for (let current = path.resolve(filePath); ; current = path.dirname(current)) {
    if (index.paths.has(current)) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
  }
  if (index.inodes.size === 0) {
    return false;
  }
  const kept = statOf(filePath);
  return kept?.nlink === 1 && index.inodes.has(inodeKey(kept));
}
