import type { Database } from "bun:sqlite";

/** Persistent memory of titles deleted from Cevarr so import lists do not add them back. */

export function excludeDeletedItem(
  db: Database,
  item: {
    readonly provider: string;
    readonly providerId: string;
    readonly type: string;
    readonly title: string;
  },
): void {
  if (item.provider === "" || item.providerId === "" || item.type === "") {
    return;
  }
  const now = new Date().toISOString();
  db.query(
    `INSERT INTO list_exclusions (provider, provider_id, type, title, excluded_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider, provider_id, type) DO UPDATE SET
       title = excluded.title,
       excluded_at = excluded.excluded_at`,
  ).run(item.provider, item.providerId, item.type, item.title, now);
}

export function isListExcluded(
  db: Readonly<Database>,
  key: { readonly provider: string; readonly providerId: string; readonly type: string },
): boolean {
  const row = db
    .query<{ ok: number }, [string, string, string]>(
      "SELECT 1 AS ok FROM list_exclusions WHERE provider = ? AND provider_id = ? AND type = ? LIMIT 1",
    )
    .get(key.provider, key.providerId, key.type);
  return row !== null;
}

/** Removes any deletion exclusion matching a restored library item. */
export function removeExclusionForItemId(db: Database, itemId: number): void {
  const row = db
    .query<{ provider: string; provider_id: string; type: string }, [number]>(
      "SELECT provider, provider_id, type FROM items WHERE id = ? LIMIT 1",
    )
    .get(itemId);
  if (row === null || row.provider === "" || row.provider_id === "") {
    return;
  }
  db.query("DELETE FROM list_exclusions WHERE provider = ? AND provider_id = ? AND type = ?").run(
    row.provider,
    row.provider_id,
    row.type,
  );
}
