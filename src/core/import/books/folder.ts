import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { BooksRepository } from "../../books/repository";
import type { ItemRow } from "../../library/repository";
import { toBookFacts } from "../../releases/matching";
import { ImportWaitsError } from "../audio/album";
import { isJournaled } from "../journal";
import { apartPaths, bookPaths } from "./layout";
import { namesIn } from "./sidecars";

/** Where a book goes, so that it shares its folder with no other book and no file of the user's. */

/** The item and the other format of its book, which may share the folder. */
function itemsOfBook(db: Readonly<Database>, itemId: number): ReadonlySet<number> {
  const rows = db
    .query<{ id: number }, [number]>(
      `SELECT item_id AS id FROM book_items
       WHERE book_id = (SELECT book_id FROM book_items WHERE item_id = ?)`,
    )
    .all(itemId);
  return new Set([itemId, ...rows.map((row) => row.id)]);
}

interface Others {
  /** Another book has files right in the folder. */
  readonly here: boolean;
  /** One of the two folders would be inside the other. */
  readonly nested: boolean;
}

/** A book file already planned for another item in the same batch. */
export interface PlannedBookPath {
  readonly itemId: number;
  readonly path: string;
}

function othersAround(
  db: Readonly<Database>,
  itemId: number,
  {
    folder,
    root,
    extra = [],
  }: { readonly folder: string; readonly root: string; readonly extra?: readonly PlannedBookPath[] },
): Others {
  // Everything under the author's folder; "0" is the character after "/".
  const top = path.join(root, path.relative(root, folder).split(path.sep)[0] ?? "");
  const start = `${top}/`;
  const end = `${top}0`;
  const own = itemsOfBook(db, itemId);
  const stored = db
    .query<{ id: number; path: string }, [string, string]>(
      "SELECT item_id AS id, path FROM media_files WHERE path >= ? AND path < ?",
    )
    .all(start, end)
    .filter((row) => !own.has(row.id))
    .map((row) => path.dirname(row.path));
  const planned = extra
    .filter((row) => !own.has(row.itemId) && row.path >= start && row.path < end)
    .map((row) => path.dirname(row.path));
  const folders = [...stored, ...planned];
  return {
    here: folders.includes(folder),
    nested: folders.some((other) => other.startsWith(`${folder}/`) || folder.startsWith(`${other}/`)),
  };
}

export interface FolderWanted {
  readonly itemId: number;
  readonly root: string;
  readonly title: string;
  readonly year: number | null;
  readonly extra?: readonly PlannedBookPath[];
}

/** The paths from the root for the book's files: the usual ones, or in a folder apart. */
function placedApart(
  db: Readonly<Database>,
  paths: readonly string[],
  { itemId, root, title, year, extra }: FolderWanted,
): readonly string[] {
  const folderOf = (names: readonly string[]): string => path.dirname(path.join(path.resolve(root), names[0] ?? ""));
  const around = (names: readonly string[]): Others =>
    othersAround(db, itemId, { folder: folderOf(names), root: path.resolve(root), extra });
  const usual = around(paths);
  if (!usual.here && !usual.nested) {
    return paths;
  }
  const taken = new ImportWaitsError([`Another book is already in "${folderOf(paths)}".`]);
  if (usual.here) {
    throw taken;
  }
  if (year === null) {
    throw new ImportWaitsError([
      `"${folderOf(paths)}" is shared with another book, and without a year of first publication this one gets no folder of its own.`,
    ]);
  }
  const apart = apartPaths(paths, { title, year });
  const other = around(apart);
  if (other.here || other.nested) {
    throw taken;
  }
  return apart;
}

/** The paths from the root for a book's files, matching a new import; null when the item is not a book. */
export function bookFilePaths(
  db: Readonly<Database>,
  books: Readonly<BooksRepository>,
  {
    item,
    root,
    extensions,
    extra,
  }: {
    readonly item: ItemRow;
    readonly root: string;
    readonly extensions: readonly string[];
    readonly extra?: readonly PlannedBookPath[];
  },
): readonly string[] | null {
  const format = books.findFormat(item.id);
  const book = format === null ? null : books.findBook(format.bookId);
  const stored = books.bookFacts(item.id);
  if (book === null || stored === null) {
    return null;
  }
  const usual = bookPaths(item.title, toBookFacts(stored), extensions);
  return placedApart(db, usual, {
    itemId: item.id,
    root,
    title: item.title,
    year: book.firstPublished ?? item.year,
    extra,
  });
}

function isSameFile(file: string, sources: readonly string[]): boolean {
  const found = lstatSync(file);
  return sources.some((source) => {
    const from = lstatSync(source);
    return from.ino === found.ino && from.dev === found.dev;
  });
}

/** A book file Cevarr did not put there stays as it is, so nothing is added beside it. */
export function assertNoForeignBook(
  db: Readonly<Database>,
  { itemId, folder }: { readonly itemId: number; readonly folder: string },
  { extensions, sources }: { readonly extensions: ReadonlySet<string>; readonly sources: readonly string[] },
): void {
  const own = itemsOfBook(db, itemId);
  const rowOf = db.query<{ id: number }, [string]>("SELECT item_id AS id FROM media_files WHERE path = ?");
  const foreign = namesIn(folder).find((name) => {
    const file = path.join(folder, name);
    const row = rowOf.get(file);
    return (
      extensions.has(path.extname(name).slice(1).toLowerCase()) &&
      !lstatSync(file).isDirectory() &&
      (row === null || !own.has(row.id)) &&
      // Left by an import that was cut off before it was recorded.
      !isSameFile(file, sources) &&
      !isJournaled(db, file, itemId)
    );
  });
  if (foreign !== undefined) {
    throw new ImportWaitsError([`"${path.join(folder, foreign)}" is already there and was not imported by Cevarr.`]);
  }
}
