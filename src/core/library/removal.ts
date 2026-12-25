import type { Database } from "bun:sqlite";
import { readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { DownloadService } from "../downloads/service";
import { createMediaFilesRepository } from "../import/repository";
import { libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";
import { registerSnapshot } from "../undo";
import { removeRows } from "../removed-rows";
import type { LibraryRepository } from "./repository";

export interface RemoveItemDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloadsService: Pick<DownloadService, "deleteForItem">;
  readonly publish?: PublishEvent | undefined;
}

export interface RemoveItemInput {
  readonly module: LibraryModule;
  readonly itemId: number;
  /** Also deletes the item's torrents and files, which cannot be undone. */
  readonly deleteFiles: boolean;
}

export interface RemovedItem {
  readonly title: string;
  /** Null when files were deleted. */
  readonly undoToken: string | null;
}

function unlinkIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // The file is already gone.
  }
}

/** Removes a folder with nothing but the cover left, and the artist folder once it is empty. */
function removeAlbumFolder(folder: string): void {
  try {
    const names = readdirSync(folder);
    if (names.every((name) => /^cover\.\w+$/u.test(name))) {
      for (const name of names) {
        unlinkSync(path.join(folder, name));
      }
      rmdirSync(folder);
      rmdirSync(path.dirname(folder));
    }
  } catch {
    // The folder is gone or still in use.
  }
}

/** What the import writes beside the files of a book. */
const BOOK_SIDECAR = /^(?:cover\.\w+|metadata\.opf)$/u;

/**
 * Removes a book folder with nothing but its sidecars left, after any disc
 * folders in it, and then the series and author folders that are empty.
 */
function removeBookFolder(folder: string, root: string): void {
  let current = folder;
  let sidecarsTaken = false;
  try {
    while (path.relative(root, current) !== "" && !path.relative(root, current).startsWith("..")) {
      const names = readdirSync(current);
      if (names.length > 0) {
        // Only the book's own folder has them to take.
        if (sidecarsTaken || !names.every((name) => BOOK_SIDECAR.test(name))) {
          return;
        }
        for (const name of names) {
          unlinkSync(path.join(current, name));
        }
        sidecarsTaken = true;
      }
      rmdirSync(current);
      current = path.dirname(current);
    }
  } catch {
    // The folder is gone or still in use.
  }
}

/** Removes the folders that only held these files of an album or a book. */
function removeFolders(
  media: LibraryDefinition["media"],
  files: readonly string[],
  root: string | null,
): void {
  for (const folder of new Set(files.map((file) => path.dirname(file)))) {
    if (media === "audio") {
      removeAlbumFolder(folder);
    } else if (media === "text" || media === "speech") {
      // Without the root folder nothing above the files is touched but their own folder.
      removeBookFolder(folder, root ?? path.dirname(folder));
    }
  }
}

/** Removes an item of a library; null when the library has no such item. */
export async function removeItem(
  deps: RemoveItemDeps,
  { module, itemId, deleteFiles }: RemoveItemInput,
): Promise<RemovedItem | null> {
  const { db, library, downloadsService, publish } = deps;
  const definition = libraryFor(module);
  const item = library.findItemById(itemId);
  if (item === null || item.module !== module || item.type !== definition.itemType) {
    return null;
  }

  const paths = deleteFiles
    ? createMediaFilesRepository(db)
        .findMediaFilesByItem(itemId)
        .map((file) => file.path)
    : [];
  if (deleteFiles) {
    // Torrents first: library files are links to the same data, so the client
    // drops one link and the last one goes here.
    await downloadsService.deleteForItem(itemId, true);
    for (const file of paths) {
      unlinkIfThere(file);
    }
    const root = library.findRootFolders(module).find(({ id }) => id === item.rootFolderId);
    removeFolders(definition.media, paths, root?.path ?? null);
  }

  const removed = removeRows(db, "items", itemId);
  if (removed === null) {
    return null;
  }
  if (paths.length > 0) {
    publish?.("media.deleted", { itemId, paths });
  }
  return {
    title: item.title,
    undoToken: deleteFiles
      ? null
      : registerSnapshot({ kind: "item", module, title: item.title, removed }),
  };
}
