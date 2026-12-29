import type { LibraryModule } from "../libraries";

/** What the releases of an indexer are downloaded with. */
export type IndexerProtocol = "torrent" | "usenet";

export interface IndexerRow {
  readonly id: number;
  readonly name: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly enabled: boolean;
  readonly priority: number;
  readonly mediaScope: LibraryModule | "both";
  readonly rateLimitMs: number;
  readonly protocol: IndexerProtocol;
  readonly consecutiveFailures: number;
  readonly lastTestedAt: string | null;
  readonly lastTestOk: boolean | null;
  readonly categories: readonly IndexerCategory[];
  readonly searchModes: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IndexerCategory {
  readonly id: string | null;
  readonly name: string;
}

export interface CreateIndexerInput {
  readonly name: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly enabled: boolean;
  readonly priority: number;
  readonly mediaScope: LibraryModule | "both";
  readonly rateLimitMs: number;
  /** Torrent when left out. */
  readonly protocol?: IndexerProtocol;
}

export interface UpdateIndexerInput {
  readonly name?: string;
  readonly url?: string;
  readonly apiKey?: string | null;
  readonly enabled?: boolean;
  readonly priority?: number;
  readonly mediaScope?: LibraryModule | "both";
  readonly rateLimitMs?: number;
  readonly protocol?: IndexerProtocol;
}

export interface IndexerCaps {
  readonly searchModes: readonly string[];
  readonly categories: readonly IndexerCategory[];
}

export interface Release {
  readonly title: string;
  readonly size: number;
  readonly seeders: number;
  readonly leechers: number;
  /** Total peers seen by the indexer (seeders + leechers); falls back to seeders+leechers. */
  readonly peers: number;
  readonly infohash: string | null;
  readonly guid: string | null;
  readonly indexer: string;
  readonly category: IndexerCategory | null;
  /** Every standard category the item names. */
  readonly categories?: readonly number[];
  readonly publishDate: string | null;
  readonly link: string | null;
  /** Torrent when left out. A usenet post has no seeders, leechers or infohash. */
  readonly protocol?: IndexerProtocol;
}

export interface FailedIndexer {
  readonly id: number;
  /** With the reason behind it when the indexer gave one. */
  readonly name: string;
}

/** The result of a test, with the reason when the indexer gave one. */
export interface IndexerTest {
  readonly ok: boolean;
  readonly reason: string | null;
}

export interface SearchOptions {
  readonly query: string;
  readonly mediaType: LibraryModule;
  readonly indexerIds?: readonly number[];
  readonly seasonNumber?: number;
  readonly episodeNumber?: number;
  /** Called for each indexer whose search failed; the others still count. */
  readonly onFailure?: (indexer: FailedIndexer) => void;
  /**
   * Answer after this time with what was found so far. The other searches run
   * on, so that an indexer with a cache, such as Jackett, has them the next time.
   */
  readonly answerWithinMs?: number;
  /** Called for each indexer that is still searching when the time is up. */
  readonly onPending?: (indexer: { readonly id: number; readonly name: string }) => void;
}

export interface IndexerAdapter {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly mediaScope: LibraryModule | "both";
  readonly supports: (mediaType: LibraryModule) => boolean;
  readonly fetchCaps: () => Promise<IndexerCaps>;
  readonly search: (options: SearchOptions) => Promise<Release[]>;
  /** The newest releases, of one library's categories when it has any. */
  readonly rssFeed: (options: { readonly query?: string; readonly mediaType?: LibraryModule }) => Promise<Release[]>;
}
