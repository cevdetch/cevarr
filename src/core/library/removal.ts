import type { Database } from "bun:sqlite";
import path from "node:path";
import type { DownloadService } from "../downloads/service";
import { createMediaFilesRepository } from "../import/repository";
import { libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";
import { registerSnapshot } from "../undo";
import { removeRows } from "../removed-rows";
import { removeAlbumFolder, removeBookFolder, unlinkIfThere } from "./folders";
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
