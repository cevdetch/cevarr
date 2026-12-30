import type { Database } from "bun:sqlite";

/** A version kept beside the item's own one, such as "4K". */
export interface ItemVersion {
  readonly id: number;
  readonly itemId: number;
  readonly name: string;
  /** Null for the default profile of the library. */
  readonly qualityProfileId: number | null;
}

export interface VersionsRepository {
  readonly add: (input: Omit<ItemVersion, "id">) => ItemVersion;
  readonly byId: (id: number) => ItemVersion | null;
}

const COLUMNS = "id, item_id AS itemId, name, quality_profile_id AS qualityProfileId";

export function createVersionsRepository(db: Database): VersionsRepository {
  return {
    add({ itemId, name, qualityProfileId }): ItemVersion {
      const added = db
        .query<ItemVersion, [number, string, number | null, string]>(
          `INSERT INTO item_versions (item_id, name, quality_profile_id, created_at)
           VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`,
        )
        .get(itemId, name, qualityProfileId, new Date().toISOString());
      if (added === null) {
        throw new Error(`Failed to add the version "${name}"`);
      }
      return added;
    },

    byId(id): ItemVersion | null {
      return db.query<ItemVersion, [number]>(`SELECT ${COLUMNS} FROM item_versions WHERE id = ?`).get(id);
    },
  };
}
