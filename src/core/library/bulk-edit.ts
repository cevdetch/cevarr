import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../libraries";

/** What a bulk edit sets; what it leaves out stays as it is on every item. */
export interface ItemChange {
  readonly monitor?: boolean;
  readonly rootFolderId?: number;
  readonly qualityProfileId?: number;
}

interface ItemFields {
  readonly monitor: number;
  readonly rootFolderId: number | null;
  readonly qualityProfileId: number | null;
}

interface ItemBefore extends ItemFields {
  readonly id: number;
  /** Tells the item apart, since a row id can be used again. */
  readonly createdAt: string;
  readonly providerId: string;
}

export interface ItemEdit {
  readonly module: LibraryModule;
  readonly change: ItemChange;
  readonly before: readonly ItemBefore[];
}

function readItem(db: Database, id: number, module: LibraryModule): ItemBefore | null {
  return db
    .query<ItemBefore, [number, string]>(
      `SELECT id, monitor, root_folder_id AS rootFolderId, quality_profile_id AS qualityProfileId,
              created_at AS createdAt, provider_id AS providerId
       FROM items WHERE id = ? AND module = ?`,
    )
    .get(id, module);
}

function writeItem(db: Database, id: number, { monitor, rootFolderId, qualityProfileId }: ItemFields): void {
  db.query("UPDATE items SET monitor = ?, root_folder_id = ?, quality_profile_id = ?, updated_at = ? WHERE id = ?").run(
    monitor,
    rootFolderId,
    qualityProfileId,
    new Date().toISOString(),
    id,
  );
}

/** Changes items of one library together and returns what they were. */
export function editItems(
  db: Database,
  itemIds: readonly number[],
  { module, change }: Pick<ItemEdit, "module" | "change">,
): ItemEdit {
  const { monitor, rootFolderId, qualityProfileId } = change;
  const before = db.transaction((): ItemBefore[] =>
    itemIds.flatMap((id) => {
      const item = readItem(db, id, module);
      if (item === null) {
        return [];
      }
      writeItem(db, id, {
        monitor: monitor === undefined ? item.monitor : Number(monitor),
        rootFolderId: rootFolderId ?? item.rootFolderId,
        qualityProfileId: qualityProfileId ?? item.qualityProfileId,
      });
      return [item];
    }),
  )();
  return { module, change, before };
}

/**
 * The items an undo would still change. A value set again since stays, and so
 * does one whose folder or profile from before is gone.
 */
function toRestore(
  db: Database,
  { module, change, before }: ItemEdit,
): readonly { readonly id: number; readonly fields: ItemFields }[] {
  const idsOf = (sql: string): ReadonlySet<number | null> =>
    new Set([
      null,
      ...db
        .query<{ id: number }, [string]>(sql)
        .all(module)
        .map(({ id }) => id),
    ]);
  const folders = idsOf("SELECT id FROM root_folders WHERE module = ?");
  const profiles = idsOf("SELECT id FROM quality_profiles WHERE media_type = ?");
  return before.flatMap((old) => {
    const now = readItem(db, old.id, module);
    if (now?.createdAt !== old.createdAt || now.providerId !== old.providerId) {
      return [];
    }
    const isOurs = {
      monitor: change.monitor !== undefined && now.monitor === Number(change.monitor),
      folder: now.rootFolderId === change.rootFolderId && folders.has(old.rootFolderId),
      profile: now.qualityProfileId === change.qualityProfileId && profiles.has(old.qualityProfileId),
    };
    const fields = {
      monitor: isOurs.monitor ? old.monitor : now.monitor,
      rootFolderId: isOurs.folder ? old.rootFolderId : now.rootFolderId,
      qualityProfileId: isOurs.profile ? old.qualityProfileId : now.qualityProfileId,
    };
    const isSame =
      fields.monitor === now.monitor &&
      fields.rootFolderId === now.rootFolderId &&
      fields.qualityProfileId === now.qualityProfileId;
    return isSame ? [] : [{ id: old.id, fields }];
  });
}

/** Whether nothing is left that an undo would change. */
export function isEditOvertaken(db: Database, edit: ItemEdit): boolean {
  return toRestore(db, edit).length === 0;
}

/** Takes a bulk edit back; the number of items that changed. */
export function undoEdit(db: Database, edit: ItemEdit): number {
  return db.transaction((): number => {
    const items = toRestore(db, edit);
    for (const { id, fields } of items) {
      writeItem(db, id, fields);
    }
    return items.length;
  })();
}
