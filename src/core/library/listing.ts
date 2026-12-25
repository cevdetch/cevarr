import type { Database } from "bun:sqlite";
import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { createWanted } from "../releases/wanted";
import type { ItemStanding, ItemStatus, Wanted } from "../releases/wanted";
import type { SettingsService } from "../settings";
import { createLibraryRepository } from "./repository";
import type { ItemSummary } from "./repository";

/** The views of a library: everything, what is monitored, or one status. */
export type LibraryFilter = "all" | "monitored" | ItemStatus;

const FILTERS: readonly LibraryFilter[] = [
  "all",
  "monitored",
  "wanted",
  "missing",
  "downloading",
  "available",
];

/** Reads a filter from an address; anything unknown shows the whole library. */
export function libraryFilter(value: string | null): LibraryFilter {
  return FILTERS.find((filter) => filter === value) ?? "all";
}

export interface ListedItem extends ItemSummary {
  readonly status: ItemStatus;
  /** Wanted episodes without a file; 1 or 0 for an item wanted as a whole. */
  readonly missing: number;
  /** A download for it failed and nothing has answered that. */
  readonly failed: boolean;
  /** A monitored series with a file that is not linked, so it is not searched. */
  readonly stopped: boolean;
}

/** Adds their standing to the items, and whether a download failed. */
function listed(
  wanted: Wanted,
  items: readonly ItemSummary[],
  standings: ReadonlyMap<number, ItemStanding>,
): readonly ListedItem[] {
  const downloads = wanted.downloads(items.map((item) => item.id));
  return items.map((item) => ({
    ...item,
    status: standings.get(item.id)?.status ?? "missing",
    missing: standings.get(item.id)?.missing ?? 0,
    failed: downloads.get(item.id)?.some((row) => row.status === "failed") ?? false,
    stopped: standings.get(item.id)?.stopped ?? false,
  }));
}

/** Adds what the items' files and downloads say about them. */
export function withStatus(
  db: Database,
  settings: SettingsService,
  items: readonly ItemSummary[],
): readonly ListedItem[] {
  const wanted = createWanted({ db, settings });
  return listed(wanted, items, wanted.standings(items.map((item) => item.id)));
}

export interface ListingOptions {
  readonly module: LibraryModule;
  readonly filter: LibraryFilter;
  readonly query: string | null;
  readonly limit: number;
  readonly offset: number;
}

/** One page of a library. */
export function listLibrary(
  db: Database,
  settings: SettingsService,
  { module, filter, ...page }: ListingOptions,
): {
  readonly items: readonly ListedItem[];
  readonly total: number;
  /** How many items the library holds, whatever the view. */
  readonly size: number;
} {
  const library = createLibraryRepository(db);
  const options = { ...page, module, type: libraryFor(module).itemType };
  const everyId = db
    .query<{ id: number }, [string]>("SELECT id FROM items WHERE module = ?")
    .all(module)
    .map((row) => row.id);
  const size = everyId.length;
  if (filter === "all" || filter === "monitored") {
    const { items, total } = library.findItems({
      ...options,
      ...(filter === "monitored" ? { monitor: true } : {}),
    });
    return { items: withStatus(db, settings, items), total, size };
  }
  const wanted = createWanted({ db, settings });
  const standings = wanted.standings(everyId);
  const ids = everyId.filter((id) => standings.get(id)?.status === filter);
  const { items, total } = library.findItems({ ...options, ids });
  return { items: listed(wanted, items, standings), total, size };
}
