import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
  type DownloadService,
  type IndexerRegistry,
  type MetadataProvider,
  type Release,
} from "../../src/core";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { JobHandlerDeps } from "../../src/core/modules";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { testGrabDecision } from "../fixtures/grab-decision";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function release(title: string, indexer = "First"): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: null,
    indexer,
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${title}`,
  };
}

interface Harness {
  readonly context: JobHandlerDeps;
  readonly grabbed: string[];
  readonly queries: string[];
}

/** Two indexers; a search answers its query with one matching release. */
function boot(feeds: Readonly<Record<string, readonly Release[]>> = {}): Harness {
  const { db } = createTestDatabase("cevarr-grab-callers-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const registry = createIndexerRegistry(db, logger, settings);
  const rows = ["First", "Second"].map((name) =>
    registry.add({
      name,
      url: `http://${name}.test`,
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    }),
  );
  const grabbed: string[] = [];
  const queries: string[] = [];
  const indexers = {
    enabled: () => rows,
    adapterFor: (id: number) => ({
      supports: (): boolean => true,
      rssFeed: async (): Promise<readonly Release[]> =>
        feeds[rows.find((row) => row.id === id)?.name ?? ""] ?? [],
    }),
    search: async (options: { readonly query: string }): Promise<Release[]> => {
      queries.push(options.query);
      return [release(`${options.query.replaceAll(" ", ".")}.1080p.BluRay`)];
    },
  } as unknown as IndexerRegistry;
  const context: JobHandlerDeps = {
    db,
    indexers,
    releases: createReleasesRepository(db),
    downloadsService: {
      grab: async (options: { readonly releaseTitle: string }): Promise<void> => {
        grabbed.push(options.releaseTitle);
      },
    } as unknown as DownloadService,
    library: createLibraryRepository(db),
    seenReleases: createSeenReleases(db),
    grabDecision: testGrabDecision(db, indexers),
    logger,
    metadata: {} as MetadataProvider,
    settings,
  };
  return { context, grabbed, queries };
}

function addItem(harness: Harness, module: "movies" | "tv", title: string): number {
  return harness.context.library.upsertItem({
    module,
    type: module === "tv" ? "series" : "movie",
    title,
    sortTitle: title,
    year: 1999,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: title,
    monitor: true,
    rootFolderId: null,
    folderPath: "",
    status: "wanted",
  }).id;
}

function addSeries(harness: Harness, title: string, episodeCount: number): void {
  const itemId = addItem(harness, "tv", title);
  harness.context.library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: "1999-01-01",
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "Season 1",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: Array.from({ length: episodeCount }, (_value, index) => ({
          episodeNumber: index + 1,
          title: `Episode ${String(index + 1)}`,
          airDate: "1999-01-01",
          overview: "",
          stillPath: "",
          monitored: true,
          absoluteNumber: null,
        })),
      },
    ],
  });
}

function addMovies(harness: Harness, count: number): void {
  for (let index = 1; index <= count; index += 1) {
    addItem(harness, "movies", `Film ${String(index).padStart(2, "0")}`);
  }
}

describe("RSS sync", () => {
  test("grabs the best release across two indexers", async () => {
    const harness = boot({
      First: [release("The.Film.1999.1080p.WEB-DL")],
      Second: [release("The.Film.1999.2160p.BluRay", "Second")],
    });
    addItem(harness, "movies", "The Film");

    const stats = await createJobHandlers("movies").rssSync(harness.context);

    expect(harness.grabbed).toEqual(["The.Film.1999.2160p.BluRay"]);
    expect(stats).toMatchObject({ indexersPolled: 2, releasesSeen: 2, grabbed: 1 });
  });
});

describe("backlog search", () => {
  test("stops at the grab cap and continues where it stopped", async () => {
    const harness = boot();
    addMovies(harness, 25);
    const handlers = createJobHandlers("movies");

    const first = await handlers.backlogSearch(harness.context);
    expect(first).toMatchObject({ itemsSearched: 20, grabbed: 20 });
    expect(harness.queries.at(-1)).toBe("Film 20 1999");

    harness.queries.length = 0;
    await handlers.backlogSearch(harness.context);
    expect(harness.queries[0]).toBe("Film 21 1999");
  });

  test("searches at most 50 items per run", async () => {
    const harness = boot();
    addMovies(harness, 60);
    const indexers = {
      enabled: () => [],
      search: async (): Promise<Release[]> => [],
    } as unknown as IndexerRegistry;
    const handlers = createJobHandlers("movies");

    const first = await handlers.backlogSearch({ ...harness.context, indexers });
    const second = await handlers.backlogSearch(harness.context);

    expect(first.itemsSearched).toBe(50);
    expect(harness.queries[0]).toBe("Film 51 1999");
    expect(second.grabbed).toBe(20);
  });

  test("queries a few wanted episodes one by one, many by title", async () => {
    const harness = boot();
    addSeries(harness, "Short Show", 2);
    addSeries(harness, "Long Show", 6);

    await createJobHandlers("tv").backlogSearch(harness.context);

    expect(harness.queries).toEqual(["Short Show S01E01", "Short Show S01E02", "Long Show"]);
    expect(harness.grabbed).toHaveLength(2);
  });
});
