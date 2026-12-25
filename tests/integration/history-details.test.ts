/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import {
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
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { ALL_MODULES } from "../../src/modules";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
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
  const database = createTestDatabase("cevarr-history-details-");
  databases.push(database);

  const logger = quietLogger();
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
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
        library,
        indexers,
        releases,
        downloads,
        downloadsService,
        importPipeline,
        metadata,
        seenReleases: createSeenReleases(database.db),
      }),
    );
  }
  app.use(downloadsRoutes({ logger, settings, library, downloads, downloadsService }));

  return { app, db: database.db };
}

// eslint-disable-next-line eslint/max-params -- test seed helper
function seedClientWithDownload(
  _db: TestDatabase["db"],
  downloads: ReturnType<typeof createDownloadRepository>,
  itemId: number,
  clientHash: string,
  releaseTitle: string,
): void {
  const client = downloads.createDownloadClient({
    name: "Main qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle,
    clientId: clientHash,
    category: "tv",
    status: "grabbed",
    size: 0,
  });
}

function createTvItem(
  db: TestDatabase["db"],
  downloads: ReturnType<typeof createDownloadRepository>,
): number {
  const library = createLibraryRepository(db);
  const rootFolder = library.addRootFolder("tv", "/data/media/tv");
  const item = library.upsertItem({
    module: "tv",
    type: "series",
    title: 'Bob\'s Burgers "The" Show',
    sortTitle: "Bob's Burgers The Show",
    year: 2011,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "tv-apostrophe",
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
  });
  downloads.createHistory({
    itemId: item.id,
    episodeId: null,
    eventType: "grab",
    data: { title: 'Bob\'s Burgers "The" Show - S01E01', clientId: "hash-1" },
  });
  seedClientWithDownload(db, downloads, item.id, "hash-1", 'Bob\'s Burgers "The" Show - S01E01');
  return item.id;
}

function createMovieItem(
  db: TestDatabase["db"],
  downloads: ReturnType<typeof createDownloadRepository>,
): number {
  const library = createLibraryRepository(db);
  const rootFolder = library.addRootFolder("movies", "/data/media/movies");
  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: 'Bob\'s Burgers "The" Movie',
    sortTitle: "Bob's Burgers The Movie",
    year: 2022,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "movie-apostrophe",
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
  });
  downloads.createHistory({
    itemId: item.id,
    episodeId: null,
    eventType: "grab",
    data: { title: 'Bob\'s Burgers "The" Movie', clientId: "hash-2" },
  });
  seedClientWithDownload(db, downloads, item.id, "hash-2", 'Bob\'s Burgers "The" Movie');
  return item.id;
}

describe("history details cell", () => {
  test("GET /history renders plain-language summary without double-escaping", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    createTvItem(db, downloads);

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();

    // Title single-escaped once in the details cell (correct HTML); no double-escaping
    // that would leave literal &#039;/&quot; text on screen.
    expect(html).toContain("&#039;s Burgers");
    expect(html).toContain("&quot;The&quot;");
    expect(html).not.toContain("&amp;#039;");
    expect(html).not.toContain("&amp;quot;");
    // Download client label is correct, not "indexer".
    expect(html).not.toContain("unknown indexer");
    expect(html).toContain("Grabbed by download client “Main qBittorrent”");
    expect(html).not.toContain("“hash-1”");
  });

  test("GET /history keeps the item column wide enough to read", async () => {
    const styles = await Bun.file("public/css/app.css").text();

    expect(styles).toMatch(/\.table__item \{\s*min-width: 11rem;/u);
    const source = await Bun.file("src/ui/routes/history.tsx").text();
    expect(source).toContain('class="table__item"');
  });

  test("GET /tv/:id history uses the summary, not raw JSON, in the main cell", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = createTvItem(db, downloads);

    const response = await app.handle(new Request(`http://localhost/tv/${String(itemId)}`));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Grabbed by download client “Main qBittorrent”");
    expect(html).toContain("&#039;s Burgers");
    // Raw JSON is behind a disclosure, not escaped in the main cell.
    expect(html).toContain("<details><summary>Technical details</summary>");
    expect(html).toContain("hash-1");
  });

  test("GET /movies/:id history uses the summary, not raw JSON, in the main cell", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = createMovieItem(db, downloads);

    const response = await app.handle(new Request(`http://localhost/movies/${String(itemId)}`));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Grabbed by download client “Main qBittorrent”");
    expect(html).toContain("&#039;s Burgers");
    expect(html).toContain("<details><summary>Technical details</summary>");
  });
});

function bootFailureItem(
  db: TestDatabase["db"],
  downloads: ReturnType<typeof createDownloadRepository>,
): number {
  const library = createLibraryRepository(db);
  const rootFolder = library.addRootFolder("tv", "/data/media/tv");
  const item = library.upsertItem({
    module: "tv",
    type: "series",
    title: "The Failed Show",
    sortTitle: "The Failed Show",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "failure-show",
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
  });
  downloads.createDownloadClient({
    name: "Main Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  downloads.createDownload({
    itemId: item.id,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: "The.Failed.Release",
    clientId: "hash-failure",
    category: "tv",
    status: "failed",
    size: 0,
  });
  return item.id;
}

function seedFailureHistory(
  db: TestDatabase["db"],
  downloads: ReturnType<typeof createDownloadRepository>,
  reason: string,
): void {
  const item = bootFailureItem(db, downloads);
  downloads.createHistory({
    itemId: item,
    episodeId: null,
    eventType: "failure",
    data: { releaseTitle: "The.Failed.Release", reason, attempts: 2 },
  });
}

describe("history failure summary", () => {
  test("GET /history shows failure category, not raw reason", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedFailureHistory(db, downloads, "qBittorrent state: stalled_uploading");

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();

    // Plain category word shown; raw reason never surfaces.
    expect(html).toContain("Download client reports an error");
    expect(html).not.toContain("qBittorrent state: stalled_uploading");
    expect(html).not.toContain("stalled_uploading");
  });

  test("GET /history keeps the raw reason stored in history data", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedFailureHistory(db, downloads, "Torrent no longer present in download client");

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Removed in your download client");
    expect(html).not.toContain("Torrent no longer present in download client");

    // Stored data keeps the full reason (logs/history keep full text).
    const events = downloads.listHistory();
    const failure = events.find((event) => event.eventType === "failure");
    expect(failure).not.toBeUndefined();
    expect(JSON.stringify(failure?.data)).toContain("Torrent no longer present in download client");
  });

  test("GET /history shows an unknown stored reason without its secrets", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    seedFailureHistory(db, downloads, "tracker said no for passkey=abc123");

    const response = await app.handle(new Request("http://localhost/history"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("Failed: Tracker said no for passkey=[removed]");
    expect(html).not.toContain("abc123");
  });

  test("the raw event data on a detail page hides secrets in the reason", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = bootFailureItem(db, downloads);
    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "failure",
      data: { releaseTitle: "The.Failed.Release", reason: "tracker said no for passkey=abc123" },
    });

    const module = createLibraryRepository(db).findItemById(itemId)?.module ?? "";
    const response = await app.handle(new Request(`http://localhost/${module}/${String(itemId)}`));
    const html = await response.text();

    expect(html).toContain("Technical details");
    expect(html).toContain("passkey=[removed]");
    expect(html).not.toContain("abc123");
  });
});

describe("history failure tone", () => {
  test("a failure badge carries the failure tone on the page and detail pages", async () => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const itemId = bootFailureItem(db, downloads);
    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "failure",
      data: { releaseTitle: "The.Failed.Release", reason: "x", attempts: 1 },
    });
    downloads.createHistory({ itemId, episodeId: null, eventType: "import", data: {} });

    const paths = ["/history", `/tv/${String(itemId)}`];
    const pages = await Promise.all(
      paths.map(async (path) => {
        const response = await app.handle(new Request(`http://localhost${path}`));
        return response.text();
      }),
    );
    for (const html of pages) {
      expect(html).toContain('<span class="badge badge--danger" data-badge-status="failure">');
      expect(html).toContain('<span class="badge badge--neutral" data-badge-status="import">');
    }
  });
});

function seedEpisodeHistory(db: TestDatabase["db"], title = "Severance"): number {
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const rootFolder = library.addRootFolder("tv", "/data/media/tv");
  const item = library.upsertItem({
    module: "tv",
    type: "series",
    title,
    sortTitle: title,
    year: 2022,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "episode-history",
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
  });
  db.run("INSERT INTO series (item_id, network, status) VALUES (?, '', '')", [item.id]);
  const season = db
    .query("INSERT INTO seasons (series_id, season_number, title) VALUES (?, 1, 'Season 1')")
    .run(item.id).lastInsertRowid;
  const episode = db
    .query(
      "INSERT INTO episodes (series_id, season_id, episode_number, title) VALUES (?, ?, 4, 'Four')",
    )
    .run(item.id, season).lastInsertRowid;
  downloads.createHistory({
    itemId: item.id,
    episodeId: Number(episode),
    eventType: "failure",
    data: { releaseTitle: "Show.S01E04.<b>.1080p", reason: "gone", attempts: 1 },
  });
  return item.id;
}

async function pageText(app: ReturnType<typeof createApp>, path: string): Promise<string> {
  const response = await app.handle(new Request(`http://localhost${path}`));
  expect(response.status).toBe(200);
  return response.text();
}

describe("history names the episode", () => {
  test("history, the series page and the dashboard say which episode and release", async () => {
    const { app, db } = bootAll();
    const itemId = seedEpisodeHistory(db);
    const release = "“Show.S01E04.&lt;b&gt;.1080p”";

    const history = await pageText(app, "/history");
    expect(history).toContain(">Severance S01E04</a>");
    expect(history).toContain(release);
    expect(history).not.toContain("<b>.1080p");

    const series = await pageText(app, `/tv/${String(itemId)}`);
    expect(series).toContain("Severance S01E04");
    expect(series).toContain(release);

    const dashboard = await pageText(app, "/");
    expect(dashboard).toContain("Severance S01E04");
    expect(dashboard).toContain("Failed · Show.S01E04.&lt;b&gt;.1080p");
  });

  test("a title with markup is escaped beside the episode", async () => {
    const { app, db } = bootAll();
    seedEpisodeHistory(db, "A <i> Show");

    const pages = await Promise.all(["/history", "/"].map(async (path) => pageText(app, path)));
    for (const html of pages) {
      expect(html).toContain("A &lt;i&gt; Show S01E04");
      expect(html).not.toContain("A <i> Show");
    }
  });
});

describe("the provider on an item page", () => {
  test.each(["movies", "tv"] as const)("is named in capitals and escaped, on /%s", async (base) => {
    const { app, db } = bootAll();
    const downloads = createDownloadRepository(db);
    const create = base === "tv" ? createTvItem : createMovieItem;
    const itemId = create(db, downloads);
    db.query("UPDATE items SET provider = 'tmdb', provider_id = '<12>' WHERE id = ?").run(itemId);

    const response = await app.handle(new Request(`http://localhost/${base}/${String(itemId)}`));
    const html = await response.text();

    expect(html).toContain("TMDB &lt;12&gt;");
    expect(html).not.toContain("tmdb / ");
  });
});
