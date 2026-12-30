import type { Database } from "bun:sqlite";
import type { DownloadService } from "../downloads/service";
import type { DownloadRepository } from "../downloads/types";
import { createMediaFilesRepository } from "../import/repository";
import type { PublishEvent } from "../modules";
import { removeRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import type { LibraryModule } from "../libraries";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { clearFiles, openRecycle } from "./recycle";
import type { ItemVersion } from "./versions";

type HeldVersion = Pick<ItemVersion, "id" | "itemId">;

/** What a version leaves behind when it goes. */
export interface VersionHoldings {
  /** Paths of its files. */
  readonly files: readonly string[];
  /** Downloads that have not left the queue or the history of the client. */
  readonly downloads: number;
}

export function versionHoldings(
  { db, downloads }: { readonly db: Database; readonly downloads: Pick<DownloadRepository, "listDownloadsByItem"> },
  { id, itemId }: HeldVersion,
): VersionHoldings {
  const files = createMediaFilesRepository(db)
    .findMediaFilesByItem(itemId)
    .filter((file) => file.versionId === id)
    .map((file) => file.path);
  const held = downloads
    .listDownloadsByItem(itemId)
    .filter((download) => download.versionId === id && download.status !== "deleted");
  return { files, downloads: held.length };
}

export interface RemoveVersionDeps {
  readonly db: Database;
  readonly downloads: Pick<DownloadRepository, "listDownloadsByItem">;
  readonly downloadsService: Pick<DownloadService, "deleteForItem">;
  readonly settings: SettingsService;
  readonly logger?: Logger | undefined;
  readonly publish?: PublishEvent | undefined;
}

export interface RemovedVersion {
  readonly removed: RemovedRows;
  /** Whether files or downloads went with it. */
  readonly final: boolean;
  /** Where its files wait in the recycle folder. */
  readonly recycledId: number | null;
}

/**
 * Removes a version. Its files and downloads go with it, for the item's own
 * version would take them for its own: "held" when it has any and the removal
 * was not told to delete them. Null when there is no such version.
 */
export async function removeVersion(
  deps: RemoveVersionDeps,
  version: HeldVersion,
  {
    deleteFiles,
    module,
    title,
  }: { readonly deleteFiles: boolean; readonly module: LibraryModule; readonly title: string },
): Promise<RemovedVersion | "held" | null> {
  const { db, downloadsService, settings, logger, publish } = deps;
  const { files, downloads } = versionHoldings(deps, version);
  const final = files.length > 0 || downloads > 0;
  if (final && !deleteFiles) {
    return "held";
  }
  const batch = final
    ? openRecycle({ db, settings, logger }, { module, itemId: version.itemId, title, reason: "version" })
    : null;
  const paths = final
    ? await clearFiles(
        batch,
        () => versionHoldings(deps, version).files,
        async () => {
          await downloadsService.deleteForItem(version.itemId, true, version.id);
        },
      )
    : [];
  const removed = removeRows(db, "item_versions", version.id);
  if (removed === null) {
    batch?.finish();
    return null;
  }
  batch?.note([removed]);
  if (paths.length > 0) {
    publish?.("media.deleted", { itemId: version.itemId, paths });
  }
  return { removed, final, recycledId: batch?.finish() ?? null };
}
