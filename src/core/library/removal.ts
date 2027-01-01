import type { Database } from "bun:sqlite";
import path from "node:path";
import type { DownloadService } from "../downloads/service";
import { createMediaFilesRepository } from "../import/repository";
import { libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import { excludeDeletedItem } from "../lists/exclusions";
import { closeReportsForDeletedItem, openReportIdsForItem } from "../requests/reports";
import type { PublishEvent } from "../modules";
import { registerSnapshot } from "../undo";
import { removeRows } from "../removed-rows";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { removeAlbumFolder, removeBookFolder } from "./folders";
import { clearFiles, openRecycle } from "./recycle";
import type { RecycleBatch } from "./recycle";
import type { ItemRow, LibraryRepository } from "./repository";

export interface RemoveItemDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloadsService: Pick<DownloadService, "deleteForItem">;
  readonly settings: SettingsService;
  readonly logger?: Logger | undefined;
  readonly publish?: PublishEvent | undefined;
}

export interface RemoveItemInput {
  readonly module: LibraryModule;
  readonly itemId: number;
  /** Also deletes the item's torrents, and its files unless the recycle folder takes them. */
  readonly deleteFiles: boolean;
}

export interface RemovedItem {
  readonly title: string;
  /** Null when files were deleted. */
  readonly undoToken: string | null;
  /** Where its files wait in the recycle folder. */
  readonly recycledId: number | null;
}

/** Removes the folders that only held these files of an album or a book. */
function removeFolders(
  media: LibraryDefinition["media"],
  files: readonly string[],
  { root, batch }: { readonly root: string | null; readonly batch: RecycleBatch | null },
): void {
  for (const folder of new Set(files.map((file) => path.dirname(file)))) {
    if (media === "audio") {
      removeAlbumFolder(folder, batch?.take);
    } else if (media === "text" || media === "speech") {
      // Without the root folder nothing above the files is touched but their own folder.
      removeBookFolder(folder, root ?? path.dirname(folder), batch?.take);
    }
  }
}

/** Takes the files of an item off the disk, with its downloads and the folders left empty. */
async function removeFiles(
  { db, library, downloadsService }: RemoveItemDeps,
  { module, item }: { readonly module: LibraryModule; readonly item: ItemRow },
  batch: RecycleBatch | null,
): Promise<readonly string[]> {
  const files = createMediaFilesRepository(db);
  const { id: itemId, rootFolderId } = item;
  const paths = await clearFiles(
    batch,
    () => files.findMediaFilesByItem(itemId).map((file) => file.path),
    async () => {
      await downloadsService.deleteForItem(itemId, true);
    },
  );
  const root = library.findRootFolders(module).find(({ id }) => id === rootFolderId);
  try {
    removeFolders(libraryFor(module).media, paths, { root: root?.path ?? null, batch });
  } catch (error) {
    batch?.putBack();
    throw error;
  }
  return paths;
}

/**
 * Removes an item of a library; null when the library has no such item. Throws a
 * RecycleError, with everything left as it was, when a file cannot be recycled.
 */
export async function removeItem(
  deps: RemoveItemDeps,
  { module, itemId, deleteFiles }: RemoveItemInput,
): Promise<RemovedItem | null> {
  const { db, library, settings, logger, publish } = deps;
  const definition = libraryFor(module);
  const item = library.findItemById(itemId);
  if (item === null || item.module !== module || item.type !== definition.itemType) {
    return null;
  }

  const batch = deleteFiles
    ? openRecycle({ db, settings, logger }, { module, itemId: null, title: item.title, reason: "deleted" })
    : null;
  const paths = deleteFiles ? await removeFiles(deps, { module, item }, batch) : [];

  const openReportIds = openReportIdsForItem(db, itemId);
  const removed = removeRows(db, "items", itemId);
  if (removed === null) {
    // Deleted twice at once: the other removal has the rows.
    batch?.finish();
    return null;
  }
  batch?.note([removed]);
  excludeDeletedItem(db, item);
  closeReportsForDeletedItem(db, openReportIds);
  if (paths.length > 0) {
    publish?.("media.deleted", { itemId, paths });
  }
  return {
    title: item.title,
    recycledId: batch?.finish() ?? null,
    undoToken: deleteFiles ? null : registerSnapshot({ kind: "item", module, title: item.title, removed }),
  };
}
