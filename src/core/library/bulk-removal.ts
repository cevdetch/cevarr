import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../libraries";
import { registerSnapshot, takeSnapshot } from "../undo";
import { RecycleError } from "./recycle";
import { removeItem } from "./removal";
import type { RemovedItem, RemoveItemDeps } from "./removal";

export interface BulkRemoval {
  readonly removed: readonly RemovedItem[];
  /** The titles that stayed, each with the reason. */
  readonly kept: readonly { readonly title: string; readonly reason: string }[];
  /** Brings back the titles whose files were left alone; null when there are none. */
  readonly undoToken: string | null;
}

/** Whether deleting the files would touch anything outside the database. */
function hasFilesOrDownloads(db: Database, itemId: number): boolean {
  return (
    db
      .query<{ found: number }, [number, number]>(
        `SELECT 1 AS found FROM media_files WHERE item_id = ?
         UNION ALL SELECT 1 FROM downloads WHERE item_id = ? AND status != 'deleted' LIMIT 1`,
      )
      .get(itemId, itemId) !== null
  );
}

/** Joins the snapshots of several removals, so that one undo brings all of them back. */
function joinSnapshots(module: LibraryModule, removed: readonly RemovedItem[]): string | null {
  const tokens = removed.flatMap(({ undoToken }) => undoToken ?? []);
  const [only] = tokens;
  if (only === undefined || tokens.length === 1) {
    return only ?? null;
  }
  const items = tokens.flatMap((token) => {
    const snapshot = takeSnapshot(token);
    return snapshot?.kind === "item" ? [{ title: snapshot.title, removed: snapshot.removed }] : [];
  });
  return registerSnapshot({ kind: "items", module, items });
}

/** Removes several items of a library. One that cannot be removed stays, and the others still go. */
export async function removeItems(
  deps: RemoveItemDeps,
  {
    module,
    itemIds,
    deleteFiles,
  }: {
    readonly module: LibraryModule;
    readonly itemIds: readonly number[];
    readonly deleteFiles: boolean;
  },
): Promise<BulkRemoval> {
  const removed: RemovedItem[] = [];
  const kept: { title: string; reason: string }[] = [];
  for (const itemId of itemIds) {
    const title = deps.library.findItemById(itemId)?.title ?? "";
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- one at a time spares the disk and the download client
      const result = await removeItem(deps, {
        module,
        itemId,
        // Without files there is nothing to delete, and the removal can be undone.
        deleteFiles: deleteFiles && hasFilesOrDownloads(deps.db, itemId),
      });
      if (result !== null) {
        removed.push(result);
      }
    } catch (error) {
      deps.logger?.warn("item not removed", { itemId, error });
      kept.push({ title, reason: error instanceof RecycleError ? error.message : "It could not be deleted." });
    }
  }
  return { removed, kept, undoToken: joinSnapshots(module, removed) };
}
