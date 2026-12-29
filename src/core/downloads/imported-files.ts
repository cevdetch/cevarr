import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";

/** Which files an import took, kept to tell later whether they were those of the torrent. */
export function rememberImportedFiles(db: Database, downloadId: number, files: readonly string[]): void {
  db.query("UPDATE downloads SET imported_from = ? WHERE id = ?").run(JSON.stringify(files), downloadId);
}

export function importedFiles(db: Database, downloadId: number): readonly string[] {
  const row = db
    .query<{ imported_from: string }, [number]>("SELECT imported_from FROM downloads WHERE id = ?")
    .get(downloadId);
  const files: unknown = JSON.parse(row?.imported_from ?? "[]");
  return Array.isArray(files) ? files.filter((file) => typeof file === "string") : [];
}

/** Whether all files lie in a folder, or are that one file. */
export function areWithin(files: readonly string[], source: string): boolean {
  const root = path.resolve(source);
  return files.every((file) => {
    const resolved = path.resolve(file);
    return resolved === root || resolved.startsWith(`${root}/`);
  });
}

function statOf(file: string): Stats | null {
  return statSync(file, { throwIfNoEntry: false }) ?? null;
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
      return kept?.nlink === 1 && sources.some((one) => one.ino === kept.ino && one.dev === kept.dev);
    });
}
