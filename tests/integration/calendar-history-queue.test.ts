/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { formatDateTime } from "../../src/ui/html";
import { todayIn } from "../../src/core/day";
import {
  APP_SETTINGS,
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { AppConfig, Logger } from "../../src/core";
import type { DownloadRepository } from "../../src/core/downloads/types";
import type { DownloadService } from "../../src/core/downloads/service";
import { listSnapshots } from "../../src/core/undo";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { ALL_MODULES } from "../../src/modules";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { startFakeClient } from "../fixtures/download-client";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { addSeries } from "../fixtures/series";
import { seedAlbum } from "../fixtures/music";
import { discardLogLine } from "../fixtures/logs";

const databases: TestDatabase[] = [];
const fakeClient = startFakeClient();

beforeEach(() => {
  fakeClient.reset();
});

afterAll(async () => {
  await fakeClient.stop();
});

// eslint-disable-next-line eslint/max-params -- test seed helper
function seedHistoryItem(
  db: TestDatabase["db"],
  title: string,
  providerId: string,
  module: "tv" | "movies" = "tv",
): number {
  const library = createLibraryRepository(db);
  const [existing] = library.findRootFolders(module);
  const rootFolder = existing ?? library.addRootFolder(module, `/data/media/${module}`);
  const item = library.upsertItem({
    module,
    type: module === "tv" ? "series" : "movie",
    title,
    sortTitle: title,
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId,
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
  });
  return item.id;
}

function historyBody(html: string): string {
  return /<tbody>[\s\S]*?<\/tbody>/u.exec(html)?.[0] ?? "";
}

function makeRetryService(reason: string): DownloadService {
  return {
    retryDownload: async () => ({
      grabbed: false,
      releaseTitle: null,
      reason,
      failure: "search",
    }),
  } as unknown as DownloadService;
}

function flashFromCookie(response: Response): string {
  expect(response.status).toBe(303);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const cookiePart = setCookie.split(";")[0] ?? "";
  return decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
}

function seedFailedDownload(downloads: DownloadRepository): number {
  downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: fakeClient.url,
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  return downloads.createDownload({
    itemId: null,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: "Failed Release",
    clientId: "hash-failed",
    category: "cevarr",
    status: "failed",
    size: 0,
  }).id;
}

function seedQueueClients(downloads: DownloadRepository): [number, number] {
  const client1 = downloads.createDownloadClient({
    name: "Main Client",
    type: "qbittorrent",
    baseUrl: fakeClient.url,
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const client2 = downloads.createDownloadClient({
    name: "Second Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8081",
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  return [client1.id, client2.id];
}

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function testConfig(directory: string, activeIds: readonly string[]): AppConfig {
  const config = loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } });
  return { ...config, modules: activeIds };
}

function bootAll(options?: { readonly downloadsService?: DownloadService }): {
  app: ReturnType<typeof createApp>;
  db: TestDatabase["db"];
  settings: ReturnType<typeof createSettingsService>;
} {
  const database = createTestDatabase("cevarr-operational-");
  databases.push(database);

  const logger = quietLogger();
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
    { key: "indexers.maxConcurrentSearches", default: "3" },
    { key: "indexers.searchTimeoutMs", default: "15000" },
    { key: "indexers.disableAfterFailures", default: "3" },
    { key: "indexers.resultCacheMs", default: "60000" },
  ]);
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: ["tv", "movies"],
  });
  const config = testConfig(database.directory, ["tv", "movies", "downloads"]);

  runMigrations(database.db, loadCoreMigrations());

  const metadata = createTmdbClient({ db: database.db, settings, logger });
  const library = createLibraryRepository(database.db);
  const indexers = createIndexerRegistry(database.db, logger, settings);
  const releases = createReleasesRepository(database.db);
  const downloads = createDownloadRepository(database.db);
  const downloadsService =
    options?.downloadsService ??
    createDownloadService({
      db: database.db,
      downloads,
      library,
      releases,
      settings,
      logger,
    });
  const importPipeline = createImportPipeline({
    db: database.db,
    downloads,
    library,
    settings,
  });
  const app = createApp({ db: database.db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db: database.db,
      logger,
      settings,
      downloadsService,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(
      manifest.routes({
        db: database.db,
        grabDecision: testGrabDecision(database.db),
        config,
        logger,
        settings,
        metadata,
        library,
        indexers,
        releases,
        downloads,
        downloadsService,
        importPipeline,
        seenReleases: createSeenReleases(database.db),
      }),
    );
  }
  app.use(
    downloadsRoutes({
      logger,
      settings,
      library,
      downloads,
      downloadsService,
    }),
  );

  return { app, db: database.db, settings };
}

describe("calendar, history, and queue retry", () => {
  test("GET /calendar renders upcoming episodes", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);

    const rootFolder = library.addRootFolder("tv", "/data/media/tv");
    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Show",
      sortTitle: "The Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "calendar-1",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertSeries(item.id, {
      itemId: item.id,
      network: "Net",
      firstAirDate: "2020-01-01",
      status: "returning",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: 1,
              title: "Episode 1",
              airDate: "2026-12-08",
              overview: "",
              stillPath: "",
              monitored: true,
            },
          ],
        },
      ],
    });

    const response = await app.handle(new Request("http://localhost/calendar?date=2026-12-08"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Calendar");
    expect(html).toContain("The Show");
    expect(html).toContain("S01E01");
  });

  test("GET /calendar filters monitored episodes", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);

    const rootFolder = library.addRootFolder("tv", "/data/media/tv");
    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Unmonitored Show",
      sortTitle: "Unmonitored Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "calendar-unmonitored-1",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertSeries(item.id, {
      itemId: item.id,
      network: "Net",
      firstAirDate: "2020-01-01",
      status: "returning",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: false,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: 1,
              title: "Unmonitored Episode",
              airDate: "2026-12-08",
              overview: "",
              stillPath: "",
              monitored: false,
            },
          ],
        },
      ],
    });

    const response = await app.handle(new Request("http://localhost/calendar?monitored=true&date=2026-12-08"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("Unmonitored Show");
    expect(html).toContain('<form method="get" action="/calendar" class="form form--inline form--compact">');
  });

  test("GET /history renders paginated history events", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);
    const downloads = createDownloadRepository(db);

    const rootFolder = library.addRootFolder("tv", "/data/media/tv");
    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "History Show",
      sortTitle: "History Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "history-1",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: item.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "History Show - S01E01",
      clientId: "hash-history",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });
    downloads.createHistory({
      itemId: item.id,
      episodeId: null,
      eventType: "grab",
      data: { title: "History Show - S01E01", clientId: "hash-history" },
    });

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("History");
    expect(html).toContain("grab");
  });

  test("GET /history filters by item ID", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);
    const downloads = createDownloadRepository(db);

    const rootFolder = library.addRootFolder("tv", "/data/media/tv");
    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Filtered Show",
      sortTitle: "Filtered Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "filtered-1",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: item.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Filtered Show - S01E01",
      clientId: "hash-filtered",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });
    downloads.createHistory({
      itemId: item.id,
      episodeId: null,
      eventType: "grab",
      data: { title: "Filtered Show - S01E01", clientId: download.clientId },
    });

    const response = await app.handle(new Request(`http://localhost/history?itemId=${item.id}`));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("grab");
  });

  test("GET /history filters by visible title, case-insensitively", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const showId = seedHistoryItem(db, "History Show", "history-title-show");
    const otherId = seedHistoryItem(db, "Other Show", "history-title-other");
    downloads.createHistory({
      itemId: showId,
      episodeId: null,
      eventType: "grab",
      data: { title: "History Show - S01E01", clientId: "hash-show" },
    });
    downloads.createHistory({
      itemId: otherId,
      episodeId: null,
      eventType: "grab",
      data: { title: "Other Show - S01E01", clientId: "hash-other" },
    });

    const response = await app.handle(new Request("http://localhost/history?title=history+show"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(historyBody(html)).toContain("History Show");
    expect(historyBody(html)).not.toContain("Other Show");
    expect(html).toContain("Showing 1–1 of 1 · page 1 of 1");
    // Empty text search is no filter.
    const allResponse = await app.handle(new Request("http://localhost/history?title="));
    const all = await allResponse.text();
    expect(historyBody(all)).toContain("History Show");
    expect(historyBody(all)).toContain("Other Show");
  });

  test("GET /history title search falls back to event data when the item is gone", async () => {
    const { app, db } = bootAll();
    // History row whose item was deleted (no items row; FKs relaxed for the seed).
    db.prepare("PRAGMA foreign_keys = OFF").run();
    db.prepare(
      `INSERT INTO history (item_id, episode_id, event_type, data, created_at)
       VALUES (999, NULL, 'import', ?, ?)`,
    ).run(JSON.stringify({ releaseTitle: "Deleted Film 2020 1080p", downloadId: 9 }), new Date().toISOString());
    db.prepare("PRAGMA foreign_keys = ON").run();

    const response = await app.handle(new Request("http://localhost/history?title=deleted+film"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Showing 1–1 of 1 · page 1 of 1");
    expect(html).toContain("Item 999");
  });

  test("GET /history combines title and itemId filters with AND semantics", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const showId = seedHistoryItem(db, "History Show", "history-and-show");
    const otherId = seedHistoryItem(db, "Other Show", "history-and-other");
    downloads.createHistory({
      itemId: showId,
      episodeId: null,
      eventType: "grab",
      data: { title: "History Show - S01E01", clientId: "hash-show" },
    });
    downloads.createHistory({
      itemId: otherId,
      episodeId: null,
      eventType: "grab",
      data: { title: "Other Show - S01E01", clientId: "hash-other" },
    });

    // Title of one show + itemId of the other: nothing matches both.
    const none = await app.handle(new Request(`http://localhost/history?title=History&itemId=${otherId}`));
    const noneHtml = await none.text();
    expect(noneHtml).toContain("Showing 0–0 of 0");
    expect(historyBody(noneHtml)).not.toContain("History Show");
    expect(historyBody(noneHtml)).not.toContain("Other Show");

    // Matching pair still finds the row.
    const some = await app.handle(new Request(`http://localhost/history?title=history&itemId=${showId}`));
    const someHtml = await some.text();
    expect(someHtml).toContain("Showing 1–1 of 1");
    expect(historyBody(someHtml)).toContain("History Show");
  });

  test("GET /history filters by event type and keeps it across pages", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = seedHistoryItem(db, "History Show", "history-event-type");
    for (const release of ["First.Grab", "Second.Grab"]) {
      downloads.createHistory({
        itemId,
        episodeId: null,
        eventType: "grab",
        data: { title: release },
      });
    }
    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "failure",
      data: { releaseTitle: "Broken.Release", reason: "qBittorrent state: missingFiles" },
    });

    const failed = await app.handle(new Request("http://localhost/history?event=failure"));
    const failedHtml = await failed.text();
    expect(failedHtml).toContain("Showing 1–1 of 1");
    expect(historyBody(failedHtml)).toContain("Failed: The download client cannot find the files on disk");
    expect(historyBody(failedHtml)).not.toContain("First.Grab");
    expect(failedHtml).toContain('<option value="failure" selected>Failed</option>');

    const paged = await app.handle(new Request("http://localhost/history?event=grab&limit=1"));
    const pagedHtml = await paged.text();
    expect(pagedHtml).toContain("Showing 1–1 of 2");
    expect(pagedHtml).toContain("limit=1&amp;offset=1&amp;event=grab");

    const unknown = await app.handle(new Request("http://localhost/history?event=nonsense"));
    expect(await unknown.text()).toContain("Showing 1–3 of 3");
  });

  test("GET /history has no item ID field but keeps an item filter from the address", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = seedHistoryItem(db, "History Show", "history-hidden-item");
    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "grab",
      data: { title: "Some.Grab" },
    });

    const plain = await app.handle(new Request("http://localhost/history"));
    expect(await plain.text()).not.toContain('name="itemId"');

    const filtered = await app.handle(new Request(`http://localhost/history?itemId=${itemId}`));
    const html = await filtered.text();
    expect(html).toContain(`<input type="hidden" name="itemId" value="${itemId}"`);
    expect(html).toContain("Showing events for one item only.");
    expect(html).not.toContain("Item ID");
  });

  test("GET /history filtered-empty page shows 'match your filters' and offers clear-filters link", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const showId = seedHistoryItem(db, "History Show", "history-empty-match");
    downloads.createHistory({
      itemId: showId,
      episodeId: null,
      eventType: "grab",
      data: { title: "History Show - S01E01", clientId: "hash-empty" },
    });

    const response = await app.handle(new Request("http://localhost/history?title=does-not-exist"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("No events match your filters.");
    expect(html).not.toContain("No history events recorded.");
    expect(html).toContain("Showing 0–0 of 0 · page 1 of 1");
    expect(html).toContain('href="/history"');
    expect(html).toContain("Show all 1 event");

    const reset = await app.handle(new Request("http://localhost/history"));
    const resetHtml = await reset.text();
    expect(historyBody(resetHtml)).toContain("History Show");
  });

  test("GET /history unfiltered-empty page keeps 'No history events recorded.'", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const showId = seedHistoryItem(db, "History Show", "history-empty-none");
    downloads.createHistory({
      itemId: showId,
      episodeId: null,
      eventType: "grab",
      data: { title: "History Show - S01E01", clientId: "hash-none" },
    });

    const response = await app.handle(new Request("http://localhost/history?title=does-not-exist"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("No events match your filters.");
    expect(html).not.toContain("No history events recorded.");
  });

  test("GET /history truly-empty history keeps 'No history events recorded.'", async () => {
    const { app } = bootAll();

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("No history events recorded.");
    expect(html).not.toContain("No events match your filters.");
  });

  test("GET /history pagination shows a real total and prev/next keep the filters", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const showId = seedHistoryItem(db, "Paginated Show", "history-paginated");
    for (let index = 0; index < 3; index++) {
      downloads.createHistory({
        itemId: showId,
        episodeId: null,
        eventType: "grab",
        data: { title: `Paginated Show - EP${String(index)}`, clientId: "hash-page" },
      });
    }

    const firstResponse = await app.handle(new Request("http://localhost/history?title=paginated&limit=2&offset=0"));
    const first = await firstResponse.text();
    expect(first).toContain("Showing 1–2 of 3 · page 1 of 2");
    expect(first).toContain("Next");
    expect(first).toContain("title=paginated");
    expect(first).not.toContain("from offset");

    const secondResponse = await app.handle(new Request("http://localhost/history?title=paginated&limit=2&offset=2"));
    const second = await secondResponse.text();
    expect(second).toContain("Showing 3–3 of 3 · page 2 of 2");
    expect(second).toContain("Previous");
    expect(second).toContain("title=paginated");
  });

  test("POST /queue/:id/retry resets a failed download", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-failed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });
    fakeClient.torrents.set("hash-failed", { hash: "hash-failed" });

    const response = await app.handle(new Request(`http://localhost/queue/${download.id}/retry`, { method: "POST" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");

    const retried = downloads.findDownload(1);
    expect(retried?.status).toBe("grabbed");
    expect(retried?.error).toBe("");
  });

  test("POST /queue/:id/retry failure shows a generic error page", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-failed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });

    const failingDownloadsService: DownloadService = {
      retryDownload: async () => {
        throw new Error("injected exception sentinel alpha-9");
      },
    } as unknown as DownloadService;

    // Re-mount downloads routes with a failing download service.
    app.use(
      downloadsRoutes({
        logger: quietLogger(),
        settings: createSettingsService(db, APP_SETTINGS),
        library: createLibraryRepository(db),
        downloads,
        downloadsService: failingDownloadsService,
      }),
    );

    const response = await app.handle(new Request(`http://localhost/queue/${download.id}/retry`, { method: "POST" }));
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).not.toContain("injected exception sentinel alpha-9");
    expect(body).toContain("Could not find another release");
    expect(body).toContain("Check that your download client is reachable");
  });

  test("POST /queue/:id/retry flash names a failure, its next step and where to take it", async () => {
    const reason = "the search failed. Check Settings → Indexers, then try again.";
    const { app, db } = bootAll({ downloadsService: makeRetryService(reason) });
    const id = seedFailedDownload(createDownloadRepository(db));

    const response = await app.handle(new Request(`http://localhost/queue/${id}/retry`, { method: "POST" }));

    const flash = flashFromCookie(response);
    expect(flash).toContain('"type":"error"');
    expect(flash).toContain(`Failed Release was left as it was: ${reason}`);
    expect(flash).toContain("/settings?section=indexers");
    expect(flash).not.toContain("/undo/");
  });

  test("POST /queue/:id/pause redirects after post", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Pause Redirect Release",
      clientId: "hash-pause",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    const response = await app.handle(new Request(`http://localhost/queue/1/pause`, { method: "POST" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(1)?.status).toBe("paused");
  });

  test("POST /queue/:id/resume redirects after post", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Resume Redirect Release",
      clientId: "hash-resume",
      category: "cevarr",
      status: "paused",
      size: 0,
    });

    const response = await app.handle(new Request(`http://localhost/queue/1/resume`, { method: "POST" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(1)?.status).toBe("downloading");
  });

  test("POST /queue/:id/delete redirects after post", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Delete Redirect Release",
      clientId: "hash-delete",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    const response = await app.handle(new Request(`http://localhost/queue/1/delete`, { method: "POST" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(1)?.status).toBe("deleted");
  });

  test("GET /queue shows attempts for a failed download", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-failed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });

    downloads.updateDownload(1, { error: "qBittorrent state: error", attempts: 3 });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Failed Release");
    expect(html).toContain("badge badge--danger");
    expect(html).toContain('data-badge-status="failed"');
    expect(html).toContain("data-queue-poll-state");
    expect(html).toContain("data-queue-announcer");
    expect(html).not.toContain("Queue refreshed.");
    expect(html).toContain("3");
    expect(html.match(/aria-sort="none"/gu)?.length ?? 0).toBe(3);
    expect(html).not.toContain("data-sort-direction");
    expect(/<button[^>]*data-sort-key[^>]*aria-sort/u.test(html)).toBe(false);
    expect(html.match(/>↕<\/span>/gu)?.length ?? 0).toBe(3);
    expect(html).toContain('<a class="page-head__help" href="/help#queue">');
  });

  test("GET /queue with an empty queue renders the announcer so a read-once departure lands", async () => {
    const { app } = bootAll();

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Queue is clear");
    expect(html).toContain("data-queue-announcer");
    expect(html).toContain('aria-live="polite"');
    expect(html.match(/data-queue-announcer/gu)?.length ?? 0).toBe(1);
  });

  test("GET /queue?status= with no match renders the announcer so a filtered-out departure lands", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);

    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloading Release",
      clientId: "hash-downloading",
      category: "movies",
      status: "downloading",
      size: 0,
    });

    const response = await app.handle(new Request("http://localhost/queue?status=failed"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("No downloads with status Failed.");
    expect(html).toContain("data-queue-announcer");
    expect(html).toContain('aria-live="polite"');
    expect(html.match(/data-queue-announcer/gu)?.length ?? 0).toBe(1);
  });

  test("GET /queue shows a qBittorrent state error in plain words with the raw text folded away", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-failed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });
    downloads.updateDownload(1, { error: "qBittorrent state: stalled_uploading", attempts: 3 });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Download client reports an error");
    expect(html).toContain("<summary>Error details</summary><code>qBittorrent state: stalled_uploading</code>");

    // Stored error is untouched (logs/history keep the full text).
    const row = downloads.findDownload(1);
    expect(row?.error).toBe("qBittorrent state: stalled_uploading");
  });

  test("GET /queue maps 'Torrent no longer present' to a plain category", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Removed Release",
      clientId: "hash-removed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });
    downloads.updateDownload(1, {
      error: "Torrent no longer present in download client",
      attempts: 1,
    });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Removed in your download client");
    expect(html).toContain("<code>Torrent no longer present in download client</code>");
    expect(downloads.findDownload(1)?.error).toBe("Torrent no longer present in download client");
  });

  test("GET /queue shows an unknown stored error in readable form", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Odd Failure",
      clientId: "hash-odd",
      category: "cevarr",
      status: "failed",
      size: 0,
    });
    downloads.updateDownload(1, { error: "Some odd operator message", attempts: 2 });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Some odd operator message");
    expect(html).not.toContain("Check it in your download client.");
    expect(downloads.findDownload(1)?.error).toBe("Some odd operator message");
  });

  test("GET /api/queue sends the plain category and the stored text apart", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-failed",
      category: "cevarr",
      status: "failed",
      size: 0,
    });
    downloads.updateDownload(1, { error: "qBittorrent state: stalled", attempts: 3 });

    const response = await app.handle(new Request("http://localhost/api/queue"));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      downloads: readonly { error: string | null; errorDetail: string | null }[];
    };
    expect(payload.downloads).toHaveLength(1);
    expect(payload.downloads[0]?.error).toBe("Download client reports an error");
    expect(payload.downloads[0]?.errorDetail).toBe("qBittorrent state: stalled");

    // Stored error is untouched (logs/history keep the full text).
    expect(downloads.findDownload(1)?.error).toBe("qBittorrent state: stalled");
  });

  test("poll script mirrors the server badge tone map and stays silent on no-op polls", async () => {
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("queueStatusTone");
    expect(source).toContain("data-badge-status");
    expect(source).toContain("badge badge--");
    expect(source).toContain("Page refreshed ");
    expect(source).toContain("(refresh failed, retrying)");
    expect(source).not.toContain("(last check ok)");
    expect(source).not.toContain('"Queue refreshed."');
    expect(source).toContain("pollFailed");
    // Row-set honesty: payload id-set projected onto the active filter's
    // statuses is compared with the rendered rows; mismatch reloads once.
    expect(source).toContain("location.reload()");
    expect(source).toContain("rowSetReloaded");
    expect(source).toContain("visibleStatuses");
    expect(source).toContain("expectedIds");
  });

  test("a table wrapper takes focus only while its table scrolls sideways", async () => {
    const script = await Bun.file("public/js/app.js").text();
    const styles = await Bun.file("public/css/app.css").text();

    expect(styles).toMatch(/\.table-wrap \{\s*overflow-x: auto;/u);
    expect(styles).not.toContain(".table td:last-child {\n    white-space: nowrap;");
    expect(script).toContain("new ResizeObserver");
    expect(script).toContain("wrap.scrollWidth > wrap.clientWidth");
    expect(script).toContain("wrap.tabIndex = 0");
    expect(script).toContain('wrap.removeAttribute("tabindex")');
  });

  test("the open navigation drawer keeps focus and makes the page behind it inert", async () => {
    const script = await Bun.file("public/js/app.js").text();

    expect(script).toContain("element.inert = open && !desktop.matches");
    expect(script).toContain('event.key !== "Tab"');
    expect(script).toContain('desktop.addEventListener("change"');
  });

  test("button elements size like link buttons", async () => {
    const styles = await Bun.file("public/css/app.css").text();

    expect(styles).toMatch(/button \{\s*all: unset;\s*box-sizing: border-box;/u);
  });

  test("poll script renders peers/seeders as em-dash when null or undefined", async () => {
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("download.numPeers === null || download.numPeers === undefined");
    expect(source).toContain("download.numSeeders === null || download.numSeeders === undefined");
    expect(source).toContain('? "—"');
    expect(source).toContain(": String(download.numPeers)");
    expect(source).toContain(": String(download.numSeeders)");
  });

  test("poll script guards queue bulk Apply until an action and a selection are chosen", async () => {
    // No DOM harness: assert the guard wiring exists in the served script.
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("refreshBulk");
    expect(source).toContain('select[name="action"]');
    expect(source).toContain("submit.disabled");
    expect(source).toContain("checked === 0");
    expect(source).toContain('action.value === ""');
    expect(source).toContain('input[name="ids"][form="queue-bulk"]');
  });

  test("poll reload preserves in-progress queue bulk selection across the reload", async () => {
    const source = await Bun.file("public/js/app.js").text();

    // Mismatch path: checked ids from the queue subtree are written after the
    // changes flag and immediately before the reload, only when non-empty.
    const changesWrite = source.indexOf('sessionStorage.setItem("cevarr:queue:changes"');
    const selectionWrite = source.indexOf('sessionStorage.setItem("cevarr:queue:selection"');
    const reload = source.indexOf("location.reload()");
    expect(changesWrite).toBeGreaterThan(-1);
    expect(selectionWrite).toBeGreaterThan(changesWrite);
    expect(reload).toBeGreaterThan(selectionWrite);
    expect(source).toContain('input[name="ids"]:checked');
    expect(source).toContain("checkedIds.length > 0");

    // Load-time restore is read-once and re-checks matching boxes still in
    // the DOM (ids for vanished rows are silently dropped), and it runs
    // before the bulk Apply guard so restored selection enables Apply.
    expect(source).toContain('sessionStorage.getItem("cevarr:queue:selection")');
    expect(source).toContain('sessionStorage.removeItem("cevarr:queue:selection")');
    expect(source).toContain("box.checked = true");
    expect(source).toContain("submit.disabled = checked === 0");
    const restore = source.indexOf('sessionStorage.getItem("cevarr:queue:selection")');
    expect(restore).toBeGreaterThan(-1);
    expect(restore).toBeLessThan(source.indexOf('querySelectorAll("#queue-bulk")'));
  });

  test("GET /queue shows client name, not raw hash, with unknown-client fallback", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const [client1, client2] = seedQueueClients(downloads);

    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client1,
      releaseTitle: "Named Client Release",
      clientId: "abc123def456",
      category: "tv",
      status: "downloading",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client2,
      releaseTitle: "Another Client Release",
      clientId: "fed654cba321",
      category: "movies",
      status: "paused",
      size: 0,
    });
    // Insert a download whose download_client_id references a missing client
    // (client was deleted after the download was created). Foreign keys block
    // removing the client through the repo, so insert the row directly.
    db.prepare("PRAGMA foreign_keys = OFF").run();
    db.prepare(
      `INSERT INTO downloads (download_client_id, release_title, client_id, category, status, size, progress, error, attempts, grabbed_at, updated_at)
       VALUES (999, 'Unknown Client Release', 'deadbeef', 'movies', 'failed', 0, 0, '', 0, ?, ?)`,
    ).run(new Date().toISOString(), new Date().toISOString());
    db.prepare("PRAGMA foreign_keys = ON").run();

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    // Client names are the primary label.
    expect(html).toContain("Main Client");
    expect(html).toContain("Second Client");
    // Deleted client degrades gracefully.
    expect(html).toContain("Unknown client");

    // The hash is present only as a muted sub-line under the client name.
    expect(html).toContain("abc123def456");
    expect(html).toContain("fed654cba321");
    expect(html).toContain("deadbeef");
    expect(html).toContain("Named Client Release");
    expect(html).toContain("Another Client Release");
    expect(html).toContain("Unknown Client Release");
  });

  test("GET /queue counts are honest: Active excludes failed, completed and deleted", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);

    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloading Release",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Paused Release",
      clientId: "hash-2",
      category: "tv",
      status: "paused",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-3",
      category: "movies",
      status: "failed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Completed Release",
      clientId: "hash-4",
      category: "movies",
      status: "completed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Deleted Release",
      clientId: "hash-5",
      category: "movies",
      status: "deleted",
      size: 0,
    });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    // Counts live only on the filter chips now — no stat cards on the queue page.
    expect(html).not.toContain("stat__value");
    expect(html).not.toContain('class="stat"');
    // Active = downloading + paused = 2; what has ended is not active.
    expect(html).toContain(`chip__count" data-queue-count="active">2`);
    expect(html).toContain(`chip__count" data-queue-count="downloading">1`);
    expect(html).toContain(`chip__count" data-queue-count="paused">1`);
    expect(html).toContain(`chip__count" data-queue-count="failed">1`);
    expect(html).toContain(`chip__count" data-queue-count="completed">1`);
    expect(html).toContain(`chip__count" data-queue-count="all">4`);
    // Deleted rows never reach the queue listing (QUEUE_STATUSES), so total
    // excludes the deleted download: downloading+paused+failed+completed = 4.
    expect(html).toContain("4 in the queue");
  });

  test("GET /queue?status= renders filter chips without JS, aria-current on active chip", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);

    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloaded Release",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-2",
      category: "movies",
      status: "failed",
      size: 0,
    });

    const response = await app.handle(new Request("http://localhost/queue?status=failed"));
    expect(response.status).toBe(200);
    const html = await response.text();

    // Chips link like dashboard stats: /queue and /queue?status=...
    // "All" chip clears the filter to /queue (no ?status param).
    expect(html).toContain('href="/queue"');
    expect(html).toContain('href="/queue?status=failed"');

    // aria-current on the active (filtered) chip only (scoped to the chips nav).
    const chipsNav = /<nav class="chips" aria-label="Queue status filters">[\s\S]*?<\/nav>/u.exec(html)?.[0] ?? "";
    expect(chipsNav.match(/aria-current="page"/gu)).toHaveLength(1);
    // Chip label text renders.
    expect(chipsNav).toContain(">Failed ");

    // Active chip page: aria-current on "Active" chip within the chips nav.
    const activeResponse = await app.handle(new Request("http://localhost/queue?status=active"));
    const activeHtml = await activeResponse.text();
    const activeChipsNav =
      /<nav class="chips" aria-label="Queue status filters">[\s\S]*?<\/nav>/u.exec(activeHtml)?.[0] ?? "";
    expect(activeHtml).toContain('href="/queue?status=active"');
    const activeChip = /<a[^>]*aria-current="page"[^>]*>Active[\s\S]*?<\/a>/u.exec(activeChipsNav);
    expect(activeChip).not.toBeNull();
  });

  test("GET /queue heading follows the active filter chip", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);

    // Seed one row per status so every filter renders the table (and its heading).
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloading Release",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Paused Release",
      clientId: "hash-2",
      category: "tv",
      status: "paused",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-3",
      category: "movies",
      status: "failed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Completed Release",
      clientId: "hash-4",
      category: "movies",
      status: "completed",
      size: 0,
    });

    const allResponse = await app.handle(new Request("http://localhost/queue"));
    expect(allResponse.status).toBe(200);
    expect(await allResponse.text()).toContain(`<h2 class="card__title">All downloads</h2>`);

    const activeResponse = await app.handle(new Request("http://localhost/queue?status=active"));
    expect(activeResponse.status).toBe(200);
    expect(await activeResponse.text()).toContain(`<h2 class="card__title">Active downloads</h2>`);

    const downloadingResponse = await app.handle(new Request("http://localhost/queue?status=downloading"));
    expect(downloadingResponse.status).toBe(200);
    expect(await downloadingResponse.text()).toContain(`<h2 class="card__title">Downloading downloads</h2>`);

    const pausedResponse = await app.handle(new Request("http://localhost/queue?status=paused"));
    expect(pausedResponse.status).toBe(200);
    expect(await pausedResponse.text()).toContain(`<h2 class="card__title">Paused downloads</h2>`);

    const failedResponse = await app.handle(new Request("http://localhost/queue?status=failed"));
    expect(failedResponse.status).toBe(200);
    expect(await failedResponse.text()).toContain(`<h2 class="card__title">Failed downloads</h2>`);

    const completedResponse = await app.handle(new Request("http://localhost/queue?status=completed"));
    expect(completedResponse.status).toBe(200);
    expect(await completedResponse.text()).toContain(`<h2 class="card__title">Completed downloads</h2>`);
  });

  test("GET /queue?status= filters the listing server-side", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);

    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloaded Release",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Failed Release",
      clientId: "hash-2",
      category: "movies",
      status: "failed",
      size: 0,
    });

    const failedResponse = await app.handle(new Request("http://localhost/queue?status=failed"));
    const failedHtml = await failedResponse.text();
    const failedBody = /<tbody>[\s\S]*?<\/tbody>/u.exec(failedHtml)?.[0] ?? "";
    expect(failedBody).toContain("Failed Release");
    expect(failedBody).not.toContain("Downloaded Release");

    const downloadingResponse = await app.handle(new Request("http://localhost/queue?status=downloading"));
    const downloadingHtml = await downloadingResponse.text();
    const downloadingBody = /<tbody>[\s\S]*?<\/tbody>/u.exec(downloadingHtml)?.[0] ?? "";
    expect(downloadingBody).toContain("Downloaded Release");
    expect(downloadingBody).not.toContain("Failed Release");

    const allResponse = await app.handle(new Request("http://localhost/queue"));
    const allHtml = await allResponse.text();
    expect(allHtml).toContain("Downloaded Release");
    expect(allHtml).toContain("Failed Release");
  });

  test("unknown status param falls back to all without error", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Fallback Release",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 0,
    });

    const response = await app.handle(new Request("http://localhost/queue?status=nonsense"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Fallback Release");
    // Active chip is current (status=all default) within the chips nav.
    const fallbackChipsNav =
      /<nav class="chips" aria-label="Queue status filters">[\s\S]*?<\/nav>/u.exec(html)?.[0] ?? "";
    expect(fallbackChipsNav.match(/aria-current="page"/gu)).toHaveLength(1);
    // The current chip is "All" (status=all default), scoped to the chips nav.
    expect(fallbackChipsNav).toContain('href="/queue" aria-current="page">All ');
  });

  test("GET /queue empty state derives action from enabled modules (tv only)", async () => {
    const database = createTestDatabase("cevarr-empty-tv-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());

    const logger = quietLogger();
    const settings = createSettingsService(database.db, [
      { key: "app.name", default: "Cevarr" },
      { key: "general.timezone", default: "UTC" },
      { key: "metadata.tmdbApiKey", default: "", secret: true },
    ]);
    const library = createLibraryRepository(database.db);
    const indexers = createIndexerRegistry(database.db, logger, settings);
    const releases = createReleasesRepository(database.db);
    const downloads = createDownloadRepository(database.db);
    const downloadsService = createDownloadService({
      db: database.db,
      downloads,
      library,
      releases,
      settings,
      logger,
    });
    const importPipeline = createImportPipeline({
      db: database.db,
      downloads,
      library,
      settings,
    });
    const registry = createModuleRegistry({
      manifests: ALL_MODULES,
      activeIds: ["tv", "movies"],
    });
    const app = createApp({ db: database.db, logger, version: "0.1.0" });
    app.use(
      withShellRoutes(app, {
        db: database.db,
        logger,
        settings,
        downloadsService,
        metadata: createTmdbClient({ db: database.db, settings, logger }),
        nav: registry.nav,
        modules: registry.modules,
      }),
    );
    for (const manifest of registry.modules) {
      app.use(
        manifest.routes({
          db: database.db,
          grabDecision: testGrabDecision(database.db),
          config: testConfig(database.directory, ["tv"]),
          logger,
          settings,
          metadata: createTmdbClient({ db: database.db, settings, logger }),
          library,
          indexers,
          releases,
          downloads,
          downloadsService,
          importPipeline,
          seenReleases: createSeenReleases(database.db),
        }),
      );
    }
    // downloadsRoutes receives modules=[tv] manifest -> tv-only empty action.
    app.use(
      downloadsRoutes({
        logger,
        settings,
        library,
        downloads,
        downloadsService,
        modules: registry.modules.filter((m) => m.id === "tv"),
      }),
    );

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Queue is clear");
    expect(html).toContain('href="/tv"');
    expect(html).toContain("Browse TV");
  });

  test("failDownload blocklists the release and increments attempts", () => {
    const database = createTestDatabase("cevarr-blocklist-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());

    const logger = quietLogger();
    const settings = createSettingsService(database.db, [
      { key: "app.name", default: "Cevarr" },
      { key: "general.timezone", default: "UTC" },
      { key: "metadata.tmdbApiKey", default: "", secret: true },
      { key: "downloads.defaultClient", default: "1" },
      { key: "blocklist.maxRetries", default: "3" },
    ]);
    const library = createLibraryRepository(database.db);
    const releases = createReleasesRepository(database.db);
    const downloads = createDownloadRepository(database.db);
    const downloadsService = createDownloadService({
      db: database.db,
      downloads,
      library,
      releases,
      settings,
      logger,
    });

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Blocklisted Release",
      clientId: "hash-blocklisted",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    downloadsService.failDownload(download.id, "qBittorrent state: error");

    expect(releases.isBlocklisted("Blocklisted Release")).toBe(true);
    const retried = downloads.findDownload(download.id);
    expect(retried?.status).toBe("failed");
    expect(retried?.error).toBe("qBittorrent state: error");
    expect(retried?.attempts).toBe(1);

    // Second failure increments attempts but does not add a duplicate blocklist entry.
    downloadsService.failDownload(download.id, "qBittorrent state: stalledDL");
    const retried2 = downloads.findDownload(download.id);
    expect(retried2?.attempts).toBe(2);
    expect(releases.listBlocklist().filter((e) => e.release_title === "Blocklisted Release").length).toBe(1);
  });

  test("POST /queue/bulk pauses downloads", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Pause Release 1",
      clientId: "hash-bulk-pause-1",
      category: "tv",
      status: "grabbed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Pause Release 2",
      clientId: "hash-bulk-pause-2",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");
    form.append("ids", "1");
    form.append("ids", "2");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");

    expect(downloads.findDownload(1)?.status).toBe("paused");
    expect(downloads.findDownload(2)?.status).toBe("paused");
    expect(fakeClient.paused).toEqual(["hash-bulk-pause-1", "hash-bulk-pause-2"]);

    const snapshots = listSnapshots().filter((entry) => entry.kind === "download");
    const pausedTitles = snapshots.filter((entry) => entry.action === "paused").map((entry) => entry.title);
    expect(pausedTitles).toContain("Bulk Pause Release 1");
    expect(pausedTitles).toContain("Bulk Pause Release 2");
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
  });

  test("POST /queue/bulk resumes downloads", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Resume Release",
      clientId: "hash-bulk-resume",
      category: "tv",
      status: "paused",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "resume");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);

    const downloaded = downloads.findDownload(1);
    expect(downloaded?.status).toBe("downloading");
    expect(fakeClient.resumed).toContain("hash-bulk-resume");
  });

  test("POST /queue/bulk removes downloads", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Remove Release",
      clientId: "hash-bulk-remove",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "remove");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("deleted");
  });

  test("GET /queue renders bulk checkbox column and bulk form", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Checkbox Release",
      clientId: "hash-checkbox",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain('action="/queue/bulk"');
    expect(html).toContain("data-confirm");
    expect(html).toContain("Apply to selected:");
    expect(html).toContain('for="queue-bulk-action"');
    expect(html).toContain('id="queue-bulk-action"');
    expect(html).toContain('name="action"');
    expect(html).toContain('<option value="" disabled selected>');
    expect(html).toContain("Choose action…");
    expect(html).toContain('class="button button--small queue__action"');
    expect(html).toContain('data-confirm="{action}"');
    expect(html).toContain('<option value="pause" data-confirm-name="Pause the selected downloads?">Pause</option>');
    expect(html).toContain('data-confirm-name="Remove the selected downloads from the queue?"');
    expect(html).toContain("They are removed from your download client. Downloaded files are kept.");
    expect(html).toContain('name="select-all"');
    expect(html).toContain('aria-label="Select all shown"');
    expect(html).toContain('<label class="queue__select"');
    expect(html).toContain('name="ids"');
    expect(html).toContain('value="1"');
    expect(html).toContain('aria-label="Select Checkbox Release"');
    expect(html).toContain("Checkbox Release");
    expect(html).toContain('name="status"');
    expect(html).toContain("data-details-toggle");
    expect(html).toContain('aria-controls="queue-details"');
    expect(html).toContain('<table class="table" id="queue-details">');
    expect(html).toContain('<th class="table__detail">Error</th>');
    expect(html).toContain(
      '<th class="table__num table__detail" title="Number of grab attempts for this release">Tries</th>',
    );
    expect(html).toContain('<td class="table__mono table__detail" data-field="error"');
    expect(html).toContain('<td class="table__num table__detail" data-field="attempts">');
  });

  test("POST /queue/bulk pause skips ineligible rows", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Grabbed",
      clientId: "hash-elig-grabbed",
      category: "tv",
      status: "grabbed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Completed",
      clientId: "hash-elig-completed",
      category: "tv",
      status: "completed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Paused",
      clientId: "hash-elig-paused",
      category: "tv",
      status: "paused",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Failed",
      clientId: "hash-elig-failed",
      category: "tv",
      status: "failed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");
    form.append("ids", "1");
    form.append("ids", "2");
    form.append("ids", "3");
    form.append("ids", "4");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("paused");
    expect(downloads.findDownload(2)?.status).toBe("completed");
    expect(downloads.findDownload(3)?.status).toBe("paused");
    expect(downloads.findDownload(4)?.status).toBe("failed");
    expect(fakeClient.paused).toEqual(["hash-elig-grabbed"]);
    expect(
      listSnapshots().filter((entry) => entry.kind === "download" && entry.title === "Bulk Eligibility Completed"),
    ).toHaveLength(0);
    expect(
      listSnapshots().filter((entry) => entry.kind === "download" && entry.title === "Bulk Eligibility Failed"),
    ).toHaveLength(0);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("Paused 1 download.");
    expect(decoded).toContain("3 skipped (not eligible for pause)");
  });

  test("POST /queue/bulk resume skips ineligible rows", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Resume Grabbed",
      clientId: "hash-elig-resume-grabbed",
      category: "tv",
      status: "grabbed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Resume Failed",
      clientId: "hash-elig-resume-failed",
      category: "tv",
      status: "failed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "resume");
    form.append("ids", "1");
    form.append("ids", "2");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("grabbed");
    expect(downloads.findDownload(2)?.status).toBe("downloading");
    expect(fakeClient.resumed).toEqual(["hash-elig-resume-failed"]);
    expect(
      listSnapshots().filter((entry) => entry.kind === "download" && entry.title === "Bulk Eligibility Resume Grabbed"),
    ).toHaveLength(0);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("1 skipped (not eligible for resume)");
  });

  test("POST /queue/bulk remove skips completed rows", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Remove Completed",
      clientId: "hash-elig-remove-completed",
      category: "tv",
      status: "completed",
      size: 0,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Remove Grabbed",
      clientId: "hash-elig-remove-grabbed",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "remove");
    form.append("ids", "1");
    form.append("ids", "2");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("completed");
    expect(downloads.findDownload(2)?.status).toBe("deleted");
    expect(
      listSnapshots().filter(
        (entry) => entry.kind === "download" && entry.title === "Bulk Eligibility Remove Completed",
      ),
    ).toHaveLength(0);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("Removed 1 download.");
    expect(decoded).toContain("1 skipped (not eligible for remove)");
  });

  test("POST /queue/bulk all skipped flash is honest", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility All Skipped",
      clientId: "hash-elig-all-skipped",
      category: "tv",
      status: "completed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("completed");
    expect(fakeClient.paused).toEqual([]);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("No selected downloads could be paused.");
    expect(decoded).toContain("1 skipped (not eligible for pause)");
  });

  test("POST /queue/bulk preserves status filter from form field", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Eligibility Filter Failed",
      clientId: "hash-elig-filter-failed",
      category: "tv",
      status: "failed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");
    form.append("status", "failed");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("?status=failed");
    expect(downloads.findDownload(1)?.status).toBe("failed");
  });

  test("POST /queue/bulk changes nothing when the client is unreachable", async () => {
    fakeClient.reachable = false;
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Shortfall Pause Release",
      clientId: "hash-shortfall",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("grabbed");
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("No selected downloads could be paused.");
    expect(decoded).toContain("1 download did not change");
  });

  test("POST /queue/bulk with a valid action and no ids makes no changes", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Guard No Ids Release",
      clientId: "hash-bulk-guard-noids",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "pause");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(1)?.status).toBe("grabbed");
    expect(fakeClient.paused).toEqual([]);
    expect(fakeClient.resumed).toEqual([]);

    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("Choose an action");
    // Snapshots are a process-wide store shared across tests, so assert no
    // snapshot was registered for this download rather than an empty store.
    expect(
      listSnapshots().filter((entry) => entry.kind === "download" && entry.title === "Bulk Guard No Ids Release"),
    ).toHaveLength(0);
  });

  test("POST /queue/bulk with ids and an empty action makes no changes", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Guard Empty Action Release",
      clientId: "hash-bulk-guard-empty",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(1)?.status).toBe("grabbed");
    expect(fakeClient.paused).toEqual([]);
    expect(fakeClient.resumed).toEqual([]);

    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("Choose an action");
    expect(
      listSnapshots().filter((entry) => entry.kind === "download" && entry.title === "Bulk Guard Empty Action Release"),
    ).toHaveLength(0);
  });

  test("POST /queue/bulk with an unknown action makes no changes", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Bulk Guard Unknown Action Release",
      clientId: "hash-bulk-guard-unknown",
      category: "tv",
      status: "grabbed",
      size: 0,
    });

    const form = new FormData();
    form.append("action", "explode");
    form.append("ids", "1");

    const response = await app.handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(downloads.findDownload(1)?.status).toBe("grabbed");
    expect(fakeClient.paused).toEqual([]);
    expect(fakeClient.resumed).toEqual([]);

    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookiePart = setCookie.split(";")[0] ?? "";
    const decoded = decodeURIComponent(cookiePart.slice(cookiePart.indexOf("=") + 1));
    expect(decoded).toContain("Choose an action");
    expect(
      listSnapshots().filter(
        (entry) => entry.kind === "download" && entry.title === "Bulk Guard Unknown Action Release",
      ),
    ).toHaveLength(0);
  });
});

const QUEUE_STATUS_FIXTURE = ["downloading", "paused", "failed", "completed"] as const;

function seedQueueStatuses(db: TestDatabase["db"]): DownloadRepository {
  const downloads = createDownloadRepository(db);
  seedQueueClients(downloads);
  for (const status of QUEUE_STATUS_FIXTURE) {
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: `${status} Release`,
      clientId: `hash-${status}`,
      category: "movies",
      status,
      size: 0,
    });
  }
  return downloads;
}

async function queueHtml(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.handle(new Request("http://localhost/queue"));
  return response.text();
}

describe("queue status at a glance", () => {
  test("a refused connection reads in words and keeps the stored text, whatever the status", async () => {
    const { app, db } = bootAll();
    const downloads = seedQueueStatuses(db);
    const id = downloads.listDownloads()[0]?.id ?? 0;
    downloads.updateDownload(id, { error: "connect ECONNREFUSED <client>:8080" });

    const html = await queueHtml(app);
    const response = await app.handle(new Request("http://localhost/api/queue"));
    const payload = (await response.json()) as {
      downloads: readonly { id: number; errorDetail: string | null }[];
    };

    expect(html).toContain("Connection refused. Check that the service is running");
    expect(html).toContain("<code>connect ECONNREFUSED &lt;client&gt;:8080</code>");
    expect(payload.downloads.find((row) => row.id === id)?.errorDetail).toBe("connect ECONNREFUSED <client>:8080");
  });

  test("GET /api/queue sends the real total, not a sum of overlapping counts", async () => {
    const { app, db } = bootAll();
    seedQueueStatuses(db);

    const response = await app.handle(new Request("http://localhost/api/queue"));
    const payload = (await response.json()) as { total: number };

    expect(payload.total).toBe(QUEUE_STATUS_FIXTURE.length);
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("payload.total");
    expect(source).not.toContain("Object.values(counts)");
    const page = await queueHtml(app);
    expect(page).toContain("data-queue-total>4 in the queue</span>");
  });

  test("a failed row shows its reason category under the status", async () => {
    const { app, db } = bootAll();
    const downloads = seedQueueStatuses(db);
    downloads.updateDownload(3, { error: "qBittorrent state: stalled" });
    downloads.updateDownload(2, { error: "qBittorrent state: stalled" });

    const html = await queueHtml(app);

    expect(html).toContain(
      '<span class="table__sub table__reason" data-field="reason">Download client reports an error</span>',
    );
    expect(html.match(/data-field="reason" hidden/gu)?.length).toBe(3);
    expect(html).toContain("<code>qBittorrent state: stalled</code>");
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain('[data-field="reason"]');
  });

  test("unknown peers have no sort value, like unknown seeders", async () => {
    const { app, db } = bootAll();
    seedQueueStatuses(db);

    const html = await queueHtml(app);

    expect(html).toMatch(/data-field="numPeers" data-sort-value="">/u);
    expect(html).not.toContain('data-sort-value="0"');
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("peers.dataset.sortValue");
  });

  test("the torrent hash sits behind the details toggle", async () => {
    const { app, db } = bootAll();
    seedQueueStatuses(db);

    const html = await queueHtml(app);

    expect(html).toMatch(/<span class="table__sub table__mono table__break table__detail"[^>]*>\s*hash-failed/u);
  });

  test("the live update announcement takes its title from the release link", async () => {
    const { app, db } = bootAll();
    seedQueueStatuses(db);

    const html = await queueHtml(app);

    expect(html).toMatch(
      /<a href="\/queue" data-field="title" class="release-name release-name--line" title="failed Release">\s*failed Release/u,
    );
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("row.querySelector('[data-field=\"title\"]')");
  });
});

async function htmlOf(app: ReturnType<typeof createApp>, address: string): Promise<string> {
  const response = await app.handle(new Request(`http://localhost${address}`));
  return response.text();
}

function seedSubjects(): { app: ReturnType<typeof createApp>; db: TestDatabase["db"] } {
  const { app, db } = bootAll();
  const downloads = createDownloadRepository(db);
  const [client] = seedQueueClients(downloads);
  const library = createLibraryRepository(db);
  const show = addSeries(library, "Severance <b>", ["2020-01-01", "2020-01-08"]);
  const rows = [
    { itemId: seedHistoryItem(db, "Heat", "heat", "movies"), releaseTitle: "Heat.1995.1080p" },
    { itemId: show.id, episodeId: show.episodeIds[1] ?? null, releaseTitle: "Severance.S01E02" },
    { itemId: show.id, releaseTitle: "Severance.S01.1080p" },
    { itemId: seedAlbum(db, "Violator"), releaseTitle: "DM-Violator-FLAC" },
    { itemId: null, releaseTitle: "Loose.Release" },
  ];
  for (const [index, row] of rows.entries()) {
    downloads.createDownload({
      episodeId: null,
      ...row,
      indexerId: null,
      downloadClientId: client,
      clientId: `hash-subject-${String(index)}`,
      category: "tv",
      status: "downloading",
      size: 0,
    });
  }
  return { app, db };
}

async function subjectQueue(): Promise<string> {
  const { app } = seedSubjects();
  return htmlOf(app, "/queue");
}

describe("the queue on a narrow screen", () => {
  test("keeps the release, grabbed, client, peers and seeders for the details", async () => {
    const html = await subjectQueue();
    const row = /<tr id="download-1"[\s\S]*?<\/tr>/u.exec(html)?.[0] ?? "";

    expect(row).toMatch(
      /class="table__sub release-name release-name--line queue__extra" title="Heat\.1995\.1080p">\s*Heat\.1995\.1080p/u,
    );
    expect(row.match(/<td[^>]*queue__extra/gu)).toHaveLength(4);
    expect(row).toMatch(/data-field="numPeers"\s+data-sort-value=""/u);
    expect(row).toMatch(/data-field="numSeeders"\s+data-sort-value=""/u);
    expect(row).toMatch(/data-field="error"\s+data-empty="true"/u);
  });

  test("has one toolbar line for the count and the help", async () => {
    const html = await subjectQueue();
    const bar = /<div class="queue__bar">[\s\S]*?<\/details>/u.exec(html)?.[0] ?? "";

    expect(bar).toContain("data-queue-total");
    expect(bar).toContain('<details class="queue__help">');
  });

  test("puts Blocked releases on the line of the count", async () => {
    const html = await subjectQueue();
    const bar = /<div class="queue__bar">[\s\S]*?<\/details>/u.exec(html)?.[0] ?? "";

    expect(bar.indexOf("/settings?section=blocklist")).toBeGreaterThan(-1);
    expect(bar.indexOf("/settings?section=blocklist")).toBeLessThan(bar.indexOf('class="queue__help"'));
  });

  test("uses the compact card wherever the table turns into cards", async () => {
    const styles = await Bun.file("public/css/app.css").text();
    const blocks = styles.match(/^ {2}@container cards \(max-width: 849px\) \{[\s\S]*?\n {2}\}\n/gmu) ?? [];
    const cards = blocks.join("");

    expect(cards).toContain(".js #queue-details tbody tr {");
    expect(cards).toContain(".js #queue-details:not(.table--details) .queue__extra");
    expect(cards).toContain('.js #queue-details td[data-field="error"][data-empty]');
  });

  test("the bulk confirmation shows the question and its buttons only", async () => {
    const styles = await Bun.file("public/css/app.css").text();
    const script = await Bun.file("public/js/app.js").text();

    // The form keeps its visible choice, so the dialog holds a button of its own.
    expect(styles).not.toContain(".confirm-dialog .queue-bulk__controls");
    // That button is named for the chosen action.
    expect(script).toContain("choice.selectedOptions[0]");
  });

  test("shows Show details beside the bulk action, outside its form", async () => {
    const html = await subjectQueue();

    expect(html).toMatch(/<\/form>\s*<button[^>]*data-details-toggle[^>]*>\s*Show details/u);
    const script = await Bun.file("public/js/app.js").text();
    expect(script).toContain('toggle.getAttribute("aria-controls")');
  });

  test("hides the extras and empty values only in cards with details closed", async () => {
    const styles = await Bun.file("public/css/app.css").text();

    expect(styles).toContain(".js #queue-details:not(.table--details) .queue__extra");
    expect(styles).toContain('.js #queue-details td[data-field="numPeers"][data-sort-value=""]');
  });
});

describe("what a download is for", () => {
  const NAMES = [
    "Heat (2020)",
    "Severance &lt;b&gt; S01E02",
    "Severance &lt;b&gt; season 1",
    "Depeche Mode – Violator",
  ];

  test.each(["/queue", "/"])("%s leads with the item and keeps the release below", async (page) => {
    const { app } = seedSubjects();

    const html = await htmlOf(app, page);

    for (const name of NAMES) {
      expect(html).toMatch(
        new RegExp(
          `<a [^>]*href="/[a-z]+/\\d+[^"]*"[^>]*>\\s*${name.replaceAll(/[()]/gu, String.raw`\$&`)}\\s*</a>`,
          "u",
        ),
      );
    }
    expect(html).toMatch(/class="[^"]*release-name[^"]*"[^>]*>\s*Heat\.1995\.1080p/u);
    expect(html).toContain("Not linked to a library item");
    expect(html).not.toContain("Severance <b>");
  });

  test.each(["/queue", "/"])("%s keeps a quoted release name inside its title", async (page) => {
    const { app, db } = seedSubjects();
    db.query("UPDATE downloads SET release_title = ? WHERE id = 1").run('Heat "x" <i>');

    const html = await htmlOf(app, page);

    expect(html).toContain('title="Heat &quot;x&quot; &lt;i&gt;"');
  });

  test("the queue's dialogs and choices name the item", async () => {
    const { app } = seedSubjects();

    const html = await htmlOf(app, "/queue");

    expect(html).toContain('data-confirm-subject="Severance &lt;b&gt; S01E02"');
    expect(html).toContain('data-subject="Severance &lt;b&gt; season 1"');
    expect(html).toContain('data-subject="Loose.Release"');
    expect(html).toContain('data-confirm-detail="Not linked to a library item.');
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain("dataset.confirmSubject");
    expect(source).toContain("[data-subject]:checked");
  });
});

function seedTitle(db: TestDatabase["db"], module: "movies" | "tv" | "music", title: string): number {
  const types = { movies: "movie", tv: "series", music: "artist" } as const;
  return createLibraryRepository(db).upsertItem({
    module,
    type: types[module],
    title,
    sortTitle: title,
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: title,
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  }).id;
}

/** Adds season 1 with one episode per air date and returns their ids in order. */
function seedEpisodes(db: TestDatabase["db"], itemId: number, airDates: readonly string[]): number[] {
  const library = createLibraryRepository(db);
  library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: null,
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "Season 1",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: airDates.map((airDate, index) => ({
          episodeNumber: index + 1,
          absoluteNumber: null,
          title: `Episode ${String(index + 1)}`,
          airDate,
          overview: "",
          stillPath: "",
          monitored: true,
        })),
      },
    ],
  });
  return library.findEpisodesBySeries(itemId).map((episode) => episode.id);
}

function linkFile(db: TestDatabase["db"], itemId: number, episodeId: number): void {
  const file = db
    .query<{ id: number }, [number, string]>(
      "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, ?, 'a.mkv', 'WEBDL-1080p', '2026-03-01T11:00:00.000Z') RETURNING id",
    )
    .get(itemId, `/data/${String(episodeId)}.mkv`);
  db.query("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(file?.id ?? 0, episodeId);
}

/** State words in page order: shown in the week view, read out in the month view. */
function statesOf(html: string): string[] {
  const spans = html.matchAll(
    /class="(?:calendar__state calendar__state--[\w-]+|sr-only)">\s*(?<state>On disk|Downloading|Missing|Not yet aired)\s*</gu,
  );
  return [...spans].map((match) => match.groups?.state ?? "");
}

describe("calendar entry state", () => {
  test.each(["week", "month"])("the %s view says where each episode stands", async (view) => {
    const { app, db } = bootAll();
    const itemId = seedTitle(db, "tv", "Stated");
    const [have, downloading] = seedEpisodes(db, itemId, ["2020-03-02", "2020-03-03", "2020-03-04"]);
    linkFile(db, itemId, have ?? 0);
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);
    downloads.createDownload({
      itemId,
      episodeId: downloading ?? null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Stated S01E02 1080p",
      clientId: "hash-stated",
      category: "cevarr",
      status: "downloading",
      size: 0,
    });

    const html = await htmlOf(app, `/calendar?view=${view}&date=2020-03-02`);

    expect(statesOf(html)).toEqual(["On disk", "Downloading", "Missing"]);
  });

  test("an episode that has not aired says so", async () => {
    const { app, db } = bootAll();
    seedEpisodes(db, seedTitle(db, "tv", "Later"), ["2099-03-02"]);

    const html = await htmlOf(app, "/calendar?date=2099-03-02");

    expect(statesOf(html)).toEqual(["Not yet aired"]);
  });

  test("the month view gives episode numbers and explains its marks", async () => {
    const { app, db } = bootAll();
    seedEpisodes(db, seedTitle(db, "tv", "Numbered"), ["2020-03-02"]);

    const html = await htmlOf(app, "/calendar?view=month&date=2020-03-02");

    expect(html).toMatch(/class="calendar__episode-code">\s*S01E01\s*</u);
    expect(html).toContain('class="calendar__legend"');
  });
});

function seedMovie(db: TestDatabase["db"], title: string, releaseDate: string): number {
  const itemId = seedTitle(db, "movies", title);
  db.query("INSERT INTO movies (item_id, runtime, release_date, studio, certification) VALUES (?, 0, ?, '', '')").run(
    itemId,
    releaseDate,
  );
  return itemId;
}

function linkMovie(db: TestDatabase["db"], itemId: number): void {
  db.query(
    "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, '/data/film.mkv', 'film.mkv', 'WEBDL-1080p', '2026-03-01T11:00:00.000Z')",
  ).run(itemId);
}

describe("calendar movies", () => {
  test.each(["week", "month"])("the %s view shows a movie on its release day", async (view) => {
    const { app, db } = bootAll();
    const itemId = seedMovie(db, "<b>Film</b>", "2020-03-02");
    seedMovie(db, "Year Only", "2020");
    seedEpisodes(db, seedTitle(db, "tv", "Show"), ["2020-03-02"]);

    const html = await htmlOf(app, `/calendar?view=${view}&date=2020-03-02`);

    expect(html).toContain(`href="/movies/${String(itemId)}"`);
    expect(html).not.toContain("<b>Film</b>");
    expect(html).not.toContain("Year Only");
    expect(statesOf(html)).toEqual(["Missing", "Missing"]);
    // The episode code already says it is a series.
    expect(html).not.toMatch(/class="calendar__kind">\s*Series\s*</u);
    expect(html).toMatch(/class="calendar__kind">\s*Movie\s*</u);
  });

  test("the subtitle names movies and the state reads as in the legend", async () => {
    const { app, db } = bootAll();
    const itemId = seedMovie(db, "Film", "2020-03-02");
    linkMovie(db, itemId);

    const html = await htmlOf(app, "/calendar?date=2020-03-02");

    expect(html).toContain("What comes out, week by week");
    expect(statesOf(html)).toEqual(["On disk"]);
    expect(html).not.toMatch(/>\s*Have\s*</u);
  });

  test("monitored only leaves out an unmonitored movie", async () => {
    const { app, db } = bootAll();
    const itemId = seedMovie(db, "Ignored", "2020-03-02");
    db.query("UPDATE items SET monitor = 0 WHERE id = ?").run(itemId);

    const all = await htmlOf(app, "/calendar?date=2020-03-02");
    const monitored = await htmlOf(app, "/calendar?date=2020-03-02&monitored=true");

    expect(all).toContain("Ignored");
    expect(monitored).not.toContain("Ignored");
  });

  test("a full month day says how many more there are and leads to them", async () => {
    const { app, db } = bootAll();
    for (const title of ["One", "Two", "Three", "Four", "Five"]) {
      seedMovie(db, title, "2020-03-02");
    }

    const html = await htmlOf(app, "/calendar?view=month&date=2020-03-15&monitored=true");

    expect(html).toContain('<a href="/calendar?view=week&date=2020-03-02&monitored=true">+2 more</a>');
  });

  test("the dashboard lists movies that are due", async () => {
    const { app, db } = bootAll();
    const none = await htmlOf(app, "/");
    const itemId = seedMovie(db, "Due Film", todayIn("UTC"));

    const html = await htmlOf(app, "/");

    expect(none).toContain("Nothing is due in the next week.");
    expect(html).toContain(`href="/movies/${String(itemId)}">Due Film</a>`);
    expect(html).toContain('<span class="table__sub">Movie</span>');
  });
});

describe("calendar today", () => {
  test("is the day in the given time zone", () => {
    const now = new Date("2026-03-01T23:30:00.000Z");

    expect(todayIn("UTC", now)).toBe("2026-03-01");
    expect(todayIn("Europe/Istanbul", now)).toBe("2026-03-02");
  });

  // 25 hours apart, so at any moment at least one of them is not on the UTC day.
  test.each(["Pacific/Kiritimati", "Pacific/Pago_Pago"])("the calendar marks today in %s", async (zone) => {
    const { app, settings } = bootAll();
    settings.set("general.timezone", zone);
    const today = todayIn(zone);

    const html = await htmlOf(app, "/calendar?view=month");

    const day = String(Number(today.slice(8)));
    expect(html).toMatch(
      new RegExp(`calendar__month-day--today[^"]*">\\s*<span class="calendar__month-number">${day}<`, "u"),
    );
    expect(html).toContain(`view=month&date=${today}`);
  });
});

describe("calendar week label", () => {
  test.each([
    ["2026-09-23", "21 Sept", "27 Sept"],
    ["2026-12-31", "28 Dec", "3 Jan"],
    ["2027-01-03", "28 Dec", "3 Jan"],
  ])("names the days shown for %s", async (date, first, last) => {
    const { app } = bootAll();

    const html = await htmlOf(app, `/calendar?date=${date}`);

    expect(html).toContain(`<span class="section-head__meta">${first} – ${last}</span>`);
    const columns = [...html.matchAll(/aria-label="\w{3} (?<day>\d+ \w+)"/gu)];
    expect([columns[0]?.groups?.day, columns.at(-1)?.groups?.day]).toEqual([first, last]);
  });
});

function hiddenOnPhones(html: string): string[] {
  const cells = html.matchAll(
    /<div class="calendar__month-day[^"]* calendar__month-day--earlier[^"]*">[\s\S]*?class="calendar__month-date">(?<date>[^<]+)</gu,
  );
  return [...cells].map((cell) => cell.groups?.date ?? "");
}

describe("the month list on a phone", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("starts at today, with the days before it folded above", async () => {
    setSystemTime(new Date("2026-03-15T12:00:00Z"));
    const { app, db } = bootAll();
    seedMovie(db, "<b>Past</b>", "2026-03-02");
    seedMovie(db, "Ahead", "2026-03-20");

    const html = await htmlOf(app, "/calendar?view=month");

    const fold =
      /<details class="calendar__earlier">\s*<summary>\s*Earlier this month\s*<\/summary>(?<inside>[\s\S]*?)<\/details>/u.exec(
        html,
      )?.groups?.inside ?? "";
    expect(fold).toContain("Mon 2 Mar");
    expect(fold).toContain("&lt;b&gt;Past");
    expect(fold).not.toContain("<b>Past");
    expect(fold).not.toContain("Ahead");
    expect(html.indexOf("calendar__earlier")).toBeLessThan(html.indexOf("calendar__month-head"));
    const hidden = hiddenOnPhones(html);
    expect(hidden).toContain("Mon 2 Mar");
    expect(hidden.at(-1)).toBe("Sat 14 Mar");
  });

  test("starts another month at its first day, with nothing folded", async () => {
    setSystemTime(new Date("2026-03-15T12:00:00Z"));
    const { app, db } = bootAll();
    seedMovie(db, "Ahead", "2026-04-02");

    const html = await htmlOf(app, "/calendar?view=month&date=2026-04-10");

    expect(html).not.toContain("calendar__earlier");
    expect(hiddenOnPhones(html)).toEqual(["Mon 30 Mar", "Tue 31 Mar"]);
  });

  test("offers nothing earlier when there was nothing", async () => {
    setSystemTime(new Date("2026-03-15T12:00:00Z"));
    const { app } = bootAll();

    const html = await htmlOf(app, "/calendar?view=month");

    expect(html).not.toContain("Earlier this month");
  });
});

describe("history entries on a phone", () => {
  test("fold a long line of detail and leave a short one as it is", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const release = "<i>Release</i>.With.A.Name.Long.Enough.To.Be.Cut.1080p.WEB-DL";
    downloads.createHistory({
      itemId: null,
      episodeId: null,
      eventType: "import",
      data: { releaseTitle: release },
    });
    downloads.createHistory({ itemId: null, episodeId: null, eventType: "retry", data: {} });

    const html = await htmlOf(app, "/history");

    expect(html).not.toContain("<i>Release");
    const folds = [...html.matchAll(/<details class="history__fold">[\s\S]*?<\/details>/gu)];
    expect(folds).toHaveLength(1);
    expect(folds[0]?.[0]).toMatch(/<summary>\s*<span class="history__line">\s*Imported “&lt;i&gt;Release/u);
    expect(html).toMatch(/<div class="table__long">\s*Found another release\s*<\/div>/u);
    expect(html).toContain('<table class="table history-table mt-4">');
  });
});

function monthDays(html: string): string[] {
  const cells = html.matchAll(
    /<div class="calendar__month-day(?<modifiers>[^"]*)">[\s\S]*?class="calendar__month-date">(?<date>[^<]+)</gu,
  );
  return [...cells]
    .filter((cell) => !(cell.groups?.modifiers ?? "").includes("--outside"))
    .map((cell) => cell.groups?.date ?? "");
}

describe("calendar month view", () => {
  test.each([
    { date: "2027-01-01", label: "January 2027", first: "Fri 1 Jan", last: "Sun 31 Jan" },
    { date: "2026-12-01", label: "December 2026", first: "Tue 1 Dec", last: "Thu 31 Dec" },
    { date: "2026-11-01", label: "November 2026", first: "Sun 1 Nov", last: "Mon 30 Nov" },
    { date: "2026-12-31", label: "December 2026", first: "Tue 1 Dec", last: "Thu 31 Dec" },
  ])("shows the month of $date, not of its Monday", async ({ date, label, first, last }) => {
    const { app } = bootAll();

    const html = await htmlOf(app, `/calendar?view=month&date=${date}`);

    expect(html).toContain(`<span class="section-head__meta">${label}</span>`);
    const days = monthDays(html);
    expect(days[0]).toBe(first);
    expect(days.at(-1)).toBe(last);
  });

  test("previous and next lead to the neighbouring months across a year", async () => {
    const { app } = bootAll();

    const html = await htmlOf(app, "/calendar?view=month&date=2027-01-01");

    expect(html).toContain("?view=month&date=2026-12-01");
    expect(html).toContain("?view=month&date=2027-02-01");
  });

  test("says which day is today in words", async () => {
    const { app } = bootAll();

    const html = await htmlOf(app, "/calendar?view=month");

    expect(html).toMatch(/calendar__month-day--today[^"]*">[\s\S]{0,200}?class="calendar__month-today">\s*Today\s*</u);
    expect(html.match(/class="calendar__month-today"/gu)).toHaveLength(1);
  });
});

describe("times on item pages and scans", () => {
  const zone = "Pacific/Kiritimati";

  test.each(["movies", "tv"] as const)(
    "a %s page gives import and history times in the configured time zone",
    async (module) => {
      const { app, db, settings } = bootAll();
      const itemId = seedTitle(db, module, "Zoned");
      db.query(
        "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, '/data/a.mkv', 'a.mkv', 'WEBDL-1080p', '2026-03-01T11:00:00.000Z')",
      ).run(itemId);
      const downloads = createDownloadRepository(db);
      downloads.createHistory({ itemId, episodeId: null, eventType: "grab", data: {} });
      const [event] = downloads.listHistory({ itemId });
      settings.set("general.timezone", zone);

      const html = await htmlOf(app, `/${module}/${String(itemId)}`);

      expect(html).toContain(formatDateTime("2026-03-01T11:00:00.000Z", zone));
      expect(html).toContain(formatDateTime(event?.createdAt, zone));
      expect(html).not.toContain(formatDateTime("2026-03-01T11:00:00.000Z"));
    },
  );

  test("a scan session gives its start in the configured time zone", async () => {
    const { app, db, settings } = bootAll();
    const { id } = db
      .query<{ id: number }, []>(
        "INSERT INTO scan_sessions (root_folder, module, status, created_at) VALUES ('/data', 'movies', 'in_progress', '2026-03-01T11:00:00.000Z') RETURNING id",
      )
      .get() ?? { id: 0 };
    settings.set("general.timezone", zone);

    const html = await htmlOf(app, `/scan/${String(id)}`);

    expect(html).toContain(formatDateTime("2026-03-01T11:00:00.000Z", zone));
  });
});

describe("dates, events and titles as they are read", () => {
  test("the queue gives the grab time in the configured time zone", async () => {
    const { app, db, settings } = bootAll();
    seedQueueStatuses(db);
    settings.set("general.timezone", "Pacific/Kiritimati");
    const [download] = createDownloadRepository(db).listDownloads();
    const local = formatDateTime(download?.grabbedAt, "Pacific/Kiritimati");

    const html = await queueHtml(app);

    expect(local).not.toBe(formatDateTime(download?.grabbedAt));
    expect(html).toContain(local);
    expect(html).toContain('data-timezone="Pacific/Kiritimati"');
  });

  test("history and recent activity name events in words", async () => {
    const { app, db } = bootAll();
    const itemId = seedTitle(db, "movies", "The Movie");
    createDownloadRepository(db).createHistory({
      itemId,
      episodeId: null,
      eventType: "grab",
      data: {},
    });

    const history = await htmlOf(app, "/history");
    const detail = await htmlOf(app, `/movies/${String(itemId)}`);
    const dashboard = await htmlOf(app, "/");

    for (const html of [history, detail]) {
      expect(html).toMatch(/data-badge-status="grab">\s*Grabbed\s*<\/span>/u);
    }
    expect(history).toContain("1 event<");
    expect(dashboard).toContain('<span class="table__sub">Grabbed</span>');
  });

  test.each(["movies", "tv"] as const)("a %s page names its title once", async (module) => {
    const { app, db } = bootAll();
    const itemId = seedTitle(db, module, "Only Once");

    const html = await htmlOf(app, `/${module}/${String(itemId)}`);

    expect(html).toMatch(/<h1 class="page-head__title">Only Once \(2020\)<\/h1>/u);
    expect(html).not.toMatch(/<h2[^>]*>\s*Only Once/u);
    expect(html).not.toContain("/ FRAME");
  });

  test("a movie page gives the release date in words", async () => {
    const { app, db } = bootAll();
    const itemId = seedTitle(db, "movies", "Dated");
    createLibraryRepository(db).upsertMovie(itemId, {
      itemId,
      runtime: 90,
      releaseDate: "1964-05-17",
      studio: "",
      certification: "",
    });

    const html = await htmlOf(app, `/movies/${String(itemId)}`);

    expect(html).toContain('<time datetime="1964-05-17">17 May 1964</time>');
  });

  test("search counts one match as one", async () => {
    const { app, db } = bootAll();
    seedTitle(db, "movies", "Solitary");

    const html = await htmlOf(app, "/search?q=Solitary");

    expect(html).toContain("1 match<");
    expect(html).not.toContain("1 matches");
    expect(html).not.toContain("both modules");
    expect(html).not.toMatch(/>\s*Film\s*</u);
  });

  test("search lists movies before TV and music", async () => {
    const { app, db } = bootAll();
    for (const module of ["music", "tv", "movies"] as const) {
      seedTitle(db, module, `Ordered ${module}`);
    }

    const html = await htmlOf(app, "/search?q=Ordered");
    const found = [...html.matchAll(/id="search-(?<module>movies|tv|music)"/gu)];

    expect(found.map((match) => match.groups?.module)).toEqual(["movies", "tv", "music"]);
  });

  test("delete buttons in the profile list are quiet and carry no number", async () => {
    const { app } = bootAll();

    const html = await htmlOf(app, "/settings?section=quality-profiles");

    expect(html).toContain("button--danger-ghost");
    expect(html).not.toMatch(/button--danger(?!-)/u);
    expect(html).not.toMatch(/<span class="table__mono">\d+<\/span>\s*<strong>/u);
    expect(html).toMatch(/<th>\s*Quality cutoff\s*<\/th>/u);
  });
});

function seedRunningAndFailed(downloads: DownloadRepository): void {
  seedQueueClients(downloads);
  for (const [releaseTitle, status] of [
    ["Running.Release", "downloading"],
    ["Broken.Release", "failed"],
  ] as const) {
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle,
      clientId: releaseTitle,
      category: "movies",
      status,
      size: 0,
    });
  }
}

async function pageText(app: ReturnType<typeof bootAll>["app"], address: string): Promise<string> {
  const response = await app.handle(new Request(address));
  return response.text();
}

describe("queue rows", () => {
  test("GET /queue lists failed downloads first, each with an anchor and its age", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);

    const html = await pageText(app, "http://localhost/queue");

    expect(html.indexOf("Broken.Release")).toBeLessThan(html.indexOf("Running.Release"));
    expect(html).toContain('<tr id="download-2" data-download-id="2">');
    expect(html).toContain('data-sort-key="grabbed"');
    expect(html).toContain("just now</time>");
  });

  test("a failed row offers another release and Remove, with the rest under More", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);

    const html = await pageText(app, "http://localhost/queue?status=failed");

    expect(html).toContain('class="button button--small queue__action">Find another release</button>');
    // Nothing to search for by hand without a library item.
    expect(html).not.toContain(">Manual search</a>");
    expect(html).toContain('button--danger-ghost queue__action">Remove</button>');
    const [shown = "", more = ""] = html.split('<details class="more">');
    expect(more).toContain('<summary class="button button--small button--ghost queue__action">');
    expect(more).toContain('action="/queue/2/resume?status=failed"');
    expect(more).toContain(">Resume in the client</button>");
    expect(shown).not.toContain('action="/queue/2/resume');
    expect(html.indexOf("/queue/2/retry")).toBeLessThan(html.indexOf('class="more"'));
    expect(html).toContain("Find another release: ");
    expect(html).toContain("keeps the same download if there is none");
    expect(html).toContain("Resume in the client: ");
    expect(html).toContain(
      '<option value="retry" data-confirm-name="Find another release for the selected downloads?"',
    );
    // The question, the release and what happens, each on its own.
    expect(html).toContain('data-confirm="Remove from queue?"');
    expect(html).toContain('data-confirm-release="Broken.Release"');
    expect(html).toContain(
      'data-confirm-detail="Not linked to a library item.\nIt is removed from your download client. Downloaded files are kept.\nYou can undo this for up to 15 minutes, until Cevarr restarts."',
    );
  });

  test("GET /queue says when no download client is enabled", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);
    const notice = "No download client is enabled";

    const before = await pageText(app, "http://localhost/queue");
    db.run("UPDATE download_clients SET enabled = 0");
    const after = await pageText(app, "http://localhost/queue");

    expect(before).not.toContain(notice);
    expect(after).toContain(notice);
    expect(after).toContain('href="/settings?section=download-clients"');
  });

  test("GET /queue without an enabled client says why once, and the search button points to it", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);
    db.run("UPDATE download_clients SET enabled = 0");

    const html = await pageText(app, "http://localhost/queue");

    expect(html.match(/id="no-client-reason"/gu)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*disabled[^>]*aria-describedby="no-client-reason"[^>]*>Find another release/u);
    expect(html).not.toContain("Cannot search:");
    expect(html).not.toContain("one in Settings");
  });

  test("several failed rows can be searched for again at once", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);
    expect(await pageText(app, "http://localhost/queue")).not.toContain("Find another release for all");

    downloads.updateDownload(1, { status: "failed" });
    const html = await pageText(app, "http://localhost/queue?status=failed");
    const form = /<form[^>]*data-confirm="Find another release for all 2[\s\S]*?<\/form>/u.exec(html)?.[0] ?? "";
    expect(form).toContain('action="/queue/bulk"');
    expect(form).toContain('name="action" value="retry"');
    expect(form).toContain('name="status" value="failed"');
    expect(form.match(/name="ids" value="(?:1|2)"/gu)).toHaveLength(2);
  });

  test("the dashboard shows how far a download is", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);
    downloads.updateDownload(1, { progress: 0.72 });

    const html = await pageText(app, "http://localhost/");

    expect(html).toMatch(/aria-valuenow="72"[^>]*aria-label="Progress for Running\.Release"/u);
    expect(html).toContain('style="width:72%"');
  });

  test("the dashboard gives a failed download's reason and links to it", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedRunningAndFailed(downloads);
    downloads.updateDownload(2, { error: "qBittorrent state: missingFiles" });

    const html = await pageText(app, "http://localhost/");

    expect(html).toContain("The download client cannot find the files on disk");
    expect(html).toContain('href="/queue?status=failed#download-2"');
    // Named under "Needs attention" only; the queue card keeps to what is under way.
    expect(html.match(/missingFiles|cannot find the files on disk/gu)).toHaveLength(1);
    expect(html).toContain('aria-label="Progress for Running.Release"');
    expect(html).not.toContain('aria-label="Progress for Broken.Release"');

    downloads.updateDownload(1, { status: "failed" });
    const both = await pageText(app, "http://localhost/");
    expect(both).toContain("2 downloads failed.");
    expect(both).toContain("Nothing else is in the queue.");
  });
});

describe("links to an episode", () => {
  test("calendar, history and queue open the series at the episode", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);
    const downloads = createDownloadRepository(db);
    const { id: itemId, episodeIds } = addSeries(library, "Linked Show", ["2026-12-08"]);
    const [episodeId = 0] = episodeIds;
    const [episode] = library.findEpisodesBySeries(itemId);
    const client = downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: fakeClient.url,
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId,
      episodeId,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Linked.Show.S01E01",
      clientId: "hash-linked",
      category: "tv",
      status: "downloading",
      size: 1,
    });
    downloads.createHistory({
      itemId,
      episodeId,
      eventType: "grab",
      data: { title: "Linked.Show.S01E01" },
    });

    const link = `href="/tv/${String(itemId)}?season=${String(episode?.seasonId)}#episode-${String(episodeId)}"`;
    const paths = ["/calendar?date=2026-12-08", "/calendar?view=month&date=2026-12-08", "/history", "/queue"];
    await Promise.all(
      paths.map(async (path) => {
        const response = await app.handle(new Request(`http://localhost${path}`));
        const html = await response.text();
        expect([path, html.includes(link)]).toEqual([path, true]);
      }),
    );
  });
});

describe("queue failure reasons", () => {
  test("a failed row without a stored error gives the last reason from history", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedQueueClients(downloads);
    const itemId = seedTitle(db, "movies", "Reasoned");
    const rows = ["Reasoned.2020.1080p", "Silent.2020.1080p"].map(
      (releaseTitle) =>
        downloads.createDownload({
          itemId,
          episodeId: null,
          indexerId: null,
          downloadClientId: 1,
          releaseTitle,
          clientId: `hash-${releaseTitle}`,
          category: "movies",
          status: "failed",
          size: 0,
        }).id,
    );
    for (const reason of ["qBittorrent state: stalled", "connect ECONNREFUSED"]) {
      downloads.createHistory({
        itemId,
        episodeId: null,
        eventType: "failure",
        data: { releaseTitle: "Reasoned.2020.1080p", reason },
      });
    }

    const html = await queueHtml(app);
    const response = await app.handle(new Request("http://localhost/api/queue"));
    const payload = (await response.json()) as {
      downloads: readonly { id: number; error: string }[];
    };
    const errorOf = (id: number | undefined): string | undefined =>
      payload.downloads.find((row) => row.id === id)?.error;

    expect(html).toContain('data-field="reason">Connection refused. Check that the service');
    expect(html).toContain('data-field="reason">No reason recorded</span>');
    expect(errorOf(rows[0])).toStartWith("Connection refused");
    expect(errorOf(rows[1])).toBe("No reason recorded");
  });
});
