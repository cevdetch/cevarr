import type { Database } from "bun:sqlite";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readAtMost } from "./books/limits";

/**
 * A note in a library folder of the files an import is about to place there, so
 * that one cut off before its rows were stored can be finished. It names each
 * file by inode, size and time of change: a file put there since does not match.
 * It also says which item and download the file was for. An entry counts only
 * while that download is not recorded as imported.
 */

export const JOURNAL_NAME = ".cevarr-placing";
const MOST_BYTES = 1024 * 1024;

export interface Owner {
  readonly item: number;
  readonly download: number;
  /** When the download was grabbed: ids are used again, this tells them apart. */
  readonly grabbed: string;
}

interface Entry extends Owner {
  readonly name: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface Staged {
  readonly tempPath: string;
  readonly destinationPath: string;
}

function entryOf(name: string, file: string, { item, download, grabbed }: Owner): Entry | null {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (found?.isFile() !== true) {
    return null;
  }
  const { dev, ino, size, mtimeMs } = found;
  return { name, dev, ino, size, mtimeMs, item, download, grabbed };
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== "object" || value === null || !("name" in value)) {
    return false;
  }
  return (
    typeof value.name === "string" &&
    path.basename(value.name) === value.name &&
    "ino" in value &&
    typeof value.ino === "number" &&
    "item" in value &&
    typeof value.item === "number" &&
    "download" in value &&
    typeof value.download === "number" &&
    "grabbed" in value &&
    typeof value.grabbed === "string"
  );
}

function read(folder: string): readonly Entry[] {
  const content = readAtMost(path.join(folder, JOURNAL_NAME), MOST_BYTES);
  if (content === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(content.toString("utf8"));
    return Array.isArray(parsed) ? parsed.filter((value) => isEntry(value)) : [];
  } catch {
    return [];
  }
}

function matches(folder: string, entry: Entry): boolean {
  const found = entryOf(entry.name, path.join(folder, entry.name), entry);
  return (
    found !== null &&
    found.dev === entry.dev &&
    found.ino === entry.ino &&
    found.size === entry.size &&
    found.mtimeMs === entry.mtimeMs
  );
}

function store(folder: string, entries: readonly Entry[]): void {
  const file = path.join(folder, JOURNAL_NAME);
  if (entries.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.cevarr-tmp-${crypto.randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(entries), { flag: "wx" });
  renameSync(temporary, file);
}

/** The entries whose file is still as it was written. */
function standing(folder: string): readonly Entry[] {
  return read(folder).filter((entry) => matches(folder, entry));
}

/** The standing entries of the item's downloads that were never recorded as imported. */
function unrecorded(db: Readonly<Database>, folder: string, item: number): readonly Entry[] {
  const isOpen = db.query<{ id: number }, [number, number, string]>(
    "SELECT id FROM downloads WHERE id = ? AND item_id = ? AND grabbed_at = ? AND imported_at IS NULL",
  );
  return standing(folder).filter(
    (entry) => entry.item === item && isOpen.get(entry.download, item, entry.grabbed) !== null,
  );
}

/** Whether an import of this item that was cut off put this very file there. */
export function isJournaled(db: Readonly<Database>, file: string, item: number): boolean {
  const name = path.basename(file);
  return unrecorded(db, path.dirname(file), item).some((entry) => entry.name === name);
}

/** The files cut off imports of this item left, unchanged since. */
export function leftovers(db: Readonly<Database>, folder: string, item: number): readonly string[] {
  return unrecorded(db, folder, item).map((entry) => path.join(folder, entry.name));
}

/** Notes the staged files before they get their names. */
export function noteStaged(folder: string, owner: Owner, staged: readonly Staged[]): void {
  const added = staged.flatMap(
    ({ tempPath, destinationPath }) =>
      entryOf(path.basename(destinationPath), tempPath, owner) ?? [],
  );
  store(folder, [...standing(folder), ...added]);
}

/** Keeps the entries of the files that are still there, after a placing that failed. */
export function pruneJournal(folder: string): void {
  store(folder, standing(folder));
}

/** Takes out the entries of a finished import. */
export function clearJournal(folder: string, { item, download }: Owner): void {
  store(
    folder,
    standing(folder).filter((entry) => entry.item !== item || entry.download !== download),
  );
}
