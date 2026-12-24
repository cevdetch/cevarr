import type { Database } from "bun:sqlite";
import { libraryFor, type LibraryModule } from "../libraries";
import { createWanted, type ItemStatus } from "../releases/wanted";
import type { SettingsService } from "../settings";
import { createLibraryRepository, type ItemSummary } from "./repository";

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
}

function listed(item: ItemSummary, status: ItemStatus): ListedItem {
  return { ...item, status };
}

/** Adds what the items' files and downloads say about them. */
export function withStatus(
  db: Database,
  settings: SettingsService,
  items: readonly ItemSummary[],
): readonly ListedItem[] {
  const statuses = createWanted({ db, settings }).statuses(items.map((item) => item.id));
  return items.map((item) => listed(item, statuses.get(item.id) ?? "missing"));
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
): { readonly items: readonly ListedItem[]; readonly total: number } {
  const library = createLibraryRepository(db);
  const options = { ...page, module, type: libraryFor(module).itemType };
  if (filter === "all" || filter === "monitored") {
    const { items, total } = library.findItems({
      ...options,
      ...(filter === "monitored" ? { monitor: true } : {}),
    });
    return { items: withStatus(db, settings, items), total };
  }
  const everyId = db
    .query<{ id: number }, [string]>("SELECT id FROM items WHERE module = ?")
    .all(module)
    .map((row) => row.id);
  const statuses = createWanted({ db, settings }).statuses(everyId);
  const ids = everyId.filter((id) => statuses.get(id) === filter);
  const { items, total } = library.findItems({ ...options, ids });
  return { items: items.map((item) => listed(item, filter)), total };
}
