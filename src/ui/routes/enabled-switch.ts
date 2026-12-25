import type { Database } from "bun:sqlite";

/** What can be switched on and off from its settings list. */
export type SwitchTarget = "indexer" | "downloadClient";

export const SWITCH_TARGETS: Readonly<
  Record<SwitchTarget, { readonly noun: string; readonly section: string; readonly select: string }>
> = {
  indexer: {
    noun: "Indexer",
    section: "/settings?section=indexers",
    select: "SELECT name, url, enabled FROM indexers WHERE id = ?",
  },
  downloadClient: {
    noun: "Download client",
    section: "/settings?section=download-clients",
    select: "SELECT name, base_url AS url, enabled FROM download_clients WHERE id = ?",
  },
};

export function findSwitch(
  db: Database,
  target: SwitchTarget,
  id: number,
): { readonly name: string; readonly url: string; readonly enabled: boolean } | null {
  const row = db
    .query<{ name: string; url: string; enabled: number }, [number]>(SWITCH_TARGETS[target].select)
    .get(id);
  return row === null ? null : { name: row.name, url: row.url, enabled: row.enabled !== 0 };
}
