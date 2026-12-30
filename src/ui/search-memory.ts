import type { Release } from "../core/indexers/types";

/** A release of a search, as its grab form names it. */
export interface FailedRelease {
  readonly title: string;
  /** Empty when the release has none. */
  readonly link: string;
}

type NewSearch = Pick<RememberedSearch, "found" | "failedIndexers" | "pendingIndexers">;

export interface RememberedSearch {
  readonly found: readonly Release[];
  /** The indexers that did not answer. */
  readonly failedIndexers: readonly string[];
  /** The indexers that were still searching. */
  readonly pendingIndexers: readonly string[];
  readonly searchedAt: Date;
  /** The release whose grab failed. */
  failed: FailedRelease | null;
}

const KEPT_FOR_MS = 10 * 60_000;
const KEPT_SEARCHES = 20;

/**
 * The last manual searches, so that a grab leads back to its results without
 * asking the indexers again. Release links can hold keys, so they are kept only here.
 */
export interface SearchMemory {
  readonly keep: (key: string, search: NewSearch) => void;
  readonly get: (key: string) => RememberedSearch | null;
}

export function createSearchMemory(now: () => number = Date.now): SearchMemory {
  const searches = new Map<string, RememberedSearch>();
  return {
    keep(key: string, search: NewSearch): void {
      searches.delete(key);
      searches.set(key, { ...search, searchedAt: new Date(now()), failed: null });
      if (searches.size > KEPT_SEARCHES) {
        const [oldest = ""] = searches.keys();
        searches.delete(oldest);
      }
    },
    get(key: string): RememberedSearch | null {
      const search = searches.get(key);
      if (search !== undefined && now() - search.searchedAt.getTime() >= KEPT_FOR_MS) {
        searches.delete(key);
        return null;
      }
      return search ?? null;
    },
  };
}
