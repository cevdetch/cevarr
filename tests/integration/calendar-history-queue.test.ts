/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createApp,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSettingsService,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createSeenReleases,
  loadConfig,
  runMigrations,
  type AppConfig,
  type Logger,
} from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { ALL_MODULES } from "../../src/modules";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: TestDatabase[] = [];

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

function bootAll(): { app: ReturnType<typeof createApp>; db: TestDatabase["db"] } {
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
  const app = createApp({ db: database.db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db: database.db,
      logger,
      settings,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(
      manifest.routes({
        db: database.db,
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
  app.use(downloadsRoutes({ settings, library, downloads }));

  return { app, db: database.db };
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
      status: "wanted",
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

    const response = await app.handle(new Request("http://localhost/calendar"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Calendar");
    expect(html).toContain("The Show");
    expect(html).toContain("S1E1");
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
      status: "wanted",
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

    const response = await app.handle(new Request("http://localhost/calendar?monitored=true"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("Unmonitored Show");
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
      status: "wanted",
    });
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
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
      status: "wanted",
    });
    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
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

  test("POST /queue/:id/retry resets a failed download", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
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

    const response = await app.handle(
      new Request(`http://localhost/queue/${download.id}/retry`, { method: "POST" }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Failed Release");

    const retried = downloads.findDownload(1);
    expect(retried?.status).toBe("grabbed");
    expect(retried?.error).toBe("");
  });

  test("GET /queue shows attempts for a failed download", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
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
    expect(html).toContain("3");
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
      baseUrl: "http://localhost:8080",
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
    expect(
      releases.listBlocklist().filter((e) => e.release_title === "Blocklisted Release").length,
    ).toBe(1);
  });
});
