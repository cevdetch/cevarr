import type { Database } from "bun:sqlite";

/** A version kept beside the item's own one, such as "4K". */
export interface ItemVersion {
  readonly id: number;
  readonly itemId: number;
  readonly name: string;
  /** Null for the default profile of the library. */
  readonly qualityProfileId: number | null;
  /** The name of a release needs at least one of these; empty for any name. */
  readonly mustHave: readonly string[];
  /** The name of a release may have none of these. */
  readonly mustNotHave: readonly string[];
  /** Searched for, as long as the item is monitored as well. */
  readonly monitor: boolean;
}

type NewVersion = Pick<ItemVersion, "itemId" | "name" | "qualityProfileId"> &
  Partial<Pick<ItemVersion, "mustHave" | "mustNotHave" | "monitor">>;

export interface VersionsRepository {
  readonly add: (input: NewVersion) => ItemVersion;
  /** Changes a version; what is absent stays as it is. */
  readonly update: (id: number, changes: Partial<Omit<ItemVersion, "id" | "itemId">>) => void;
  readonly byId: (id: number) => ItemVersion | null;
  /** The further versions of these items, in the order they were added. */
  readonly ofItems: (itemIds: readonly number[]) => readonly ItemVersion[];
}

interface VersionRow extends Omit<ItemVersion, "mustHave" | "mustNotHave" | "monitor"> {
  readonly mustHave: string;
  readonly mustNotHave: string;
  readonly monitor: number;
}

const COLUMNS = `id, item_id AS itemId, name, quality_profile_id AS qualityProfileId,
  must_have AS mustHave, must_not_have AS mustNotHave, monitor`;

function words(stored: string): readonly string[] {
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed) ? parsed.filter((word) => typeof word === "string") : [];
}

function versionOf(row: VersionRow): ItemVersion {
  return {
    ...row,
    mustHave: words(row.mustHave),
    mustNotHave: words(row.mustNotHave),
    monitor: row.monitor !== 0,
  };
}

export function createVersionsRepository(db: Database): VersionsRepository {
  function byId(id: number): ItemVersion | null {
    const row = db.query<VersionRow, [number]>(`SELECT ${COLUMNS} FROM item_versions WHERE id = ?`).get(id);
    return row === null ? null : versionOf(row);
  }

  return {
    add({ itemId, name, qualityProfileId, mustHave = [], mustNotHave = [], monitor = true }): ItemVersion {
      const added = db
        .query<VersionRow, [number, string, number | null, string, string, number, string]>(
          `INSERT INTO item_versions (item_id, name, quality_profile_id, must_have, must_not_have, monitor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
        )
        .get(
          itemId,
          name,
          qualityProfileId,
          JSON.stringify(mustHave),
          JSON.stringify(mustNotHave),
          monitor ? 1 : 0,
          new Date().toISOString(),
        );
      if (added === null) {
        throw new Error(`Failed to add the version "${name}"`);
      }
      return versionOf(added);
    },

    update(id, changes): void {
      const current = byId(id);
      if (current === null) {
        return;
      }
      const { name, qualityProfileId, mustHave, mustNotHave, monitor } = { ...current, ...changes };
      db.query(
        `UPDATE item_versions SET name = ?, quality_profile_id = ?, must_have = ?, must_not_have = ?, monitor = ?
         WHERE id = ?`,
      ).run(name, qualityProfileId, JSON.stringify(mustHave), JSON.stringify(mustNotHave), monitor ? 1 : 0, id);
    },

    byId,

    ofItems(itemIds): readonly ItemVersion[] {
      return db
        .query<VersionRow, [string]>(
          `SELECT ${COLUMNS} FROM item_versions WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
        )
        .all(JSON.stringify(itemIds))
        .map((row) => versionOf(row));
    },
  };
}
