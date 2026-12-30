import { readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ownSidecars } from "../import/books/sidecars";
import { JOURNAL_NAME } from "../import/journal";

/** Taking away library files and the folders that only held them. */

export function unlinkIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // The file is already gone.
  }
}

/** Takes a file off the disk, for good unless told otherwise. */
type TakeFile = (file: string) => unknown;

/** Removes a folder with nothing but the cover left, and the artist folder once it is empty. */
export function removeAlbumFolder(folder: string, take: TakeFile = unlinkSync): void {
  try {
    const names = readdirSync(folder);
    if (names.every((name) => /^cover\.\w+$/u.test(name))) {
      for (const name of names) {
        take(path.join(folder, name));
      }
      rmdirSync(folder);
      rmdirSync(path.dirname(folder));
    }
  } catch {
    // The folder is gone or still in use.
  }
}

/** Names the import writes beside the files of a book. */
const BOOK_SIDECAR = /^(?:cover\.\w+|metadata\.opf)$/u;

/**
 * Removes a book folder with nothing but its sidecars left, after any disc
 * folders in it, and then the series and author folders that are empty. Only
 * sidecars known to be Cevarr's are deleted; the folder stays with any other.
 */
export function removeBookFolder(folder: string, root: string, take: TakeFile = unlinkSync): void {
  let current = folder;
  let sidecarsTaken = false;
  try {
    while (path.relative(root, current) !== "" && !path.relative(root, current).startsWith("..")) {
      // The note of a cut off import goes with a folder that holds nothing else.
      const names = readdirSync(current).filter((name) => name !== JOURNAL_NAME);
      if (names.length > 0) {
        // Only the book's own folder has them to take.
        if (sidecarsTaken || !names.every((name) => BOOK_SIDECAR.test(name))) {
          return;
        }
        const own = ownSidecars(current).names;
        for (const name of own) {
          take(path.join(current, name));
        }
        sidecarsTaken = true;
        if (names.some((name) => !own.includes(name))) {
          return;
        }
      }
      rmSync(path.join(current, JOURNAL_NAME), { force: true });
      rmdirSync(current);
      current = path.dirname(current);
    }
  } catch {
    // The folder is gone or still in use.
  }
}
