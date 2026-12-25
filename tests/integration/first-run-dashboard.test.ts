/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { AppConfig } from "../../src/core";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { ALL_MODULES } from "../../src/modules";
import { withShellRoutes } from "../../src/ui/routes";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { addSeries } from "../fixtures/series";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function bootDashboard(): {
  app: ReturnType<typeof createApp>;
  db: Database;
  library: ReturnType<typeof createLibraryRepository>;
  indexers: ReturnType<typeof createIndexerRegistry>;
  downloads: ReturnType<typeof createDownloadRepository>;
  settings: ReturnType<typeof createSettingsService>;
} {
  const { db } = createTestDatabase("cevarr-first-run-dashboard-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const downloads = createDownloadRepository(db);
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv", "movies"] });
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService: testDownloadsService(db, settings, logger),
      metadata: {} as never,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  return { app, db, library, indexers, downloads, settings };
}

function bootAllModules(): {
  app: ReturnType<typeof createApp>;
  library: ReturnType<typeof createLibraryRepository>;
} {
  const database = createTestDatabase("cevarr-dashboard-modules-");
  databases.push(database.db);
  runMigrations(database.db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  const library = createLibraryRepository(database.db);
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv", "movies"] });
  const config: AppConfig = {
    ...loadConfig({ cwd: database.directory, env: { CEVARR_DATA_DIR: "." } }),
    modules: ["tv", "movies", "downloads"],
  };
  const metadata = createTmdbClient({ db: database.db, settings, logger });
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
  return { app, library };
}

async function getDashboard(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.handle(new Request("http://localhost/"));
  expect(response.status).toBe(200);
  return response.text();
}

// eslint-disable-next-line eslint/max-params -- test seed helper
function seedWantedItem(
  library: ReturnType<typeof createLibraryRepository>,
  module: "tv" | "movies",
  title: string,
  providerId: string,
): void {
  if (module === "tv") {
    addSeries(library, title, ["2020-01-01", "2020-01-08", "2020-01-15"]);
    return;
  }
  const [existing] = library.findRootFolders(module);
  const rootFolder = existing ?? library.addRootFolder(module, `/data/media/${module}`);
  library.upsertItem({
    module,
    type: "movie",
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
}

function expectOrder(html: string, labels: readonly string[]): void {
  let previousIndex = -1;
  for (const label of labels) {
    const index = html.indexOf(label);
    expect(index, `expected "${label}" to appear`).toBeGreaterThan(previousIndex);
    previousIndex = index;
  }
}

/** The kind of dot beside a line of the health band. */
function dot(html: string, label: string): string | undefined {
  const pattern = `health__dot--(?<kind>\\w+)"[^>]*></span>\\s*<span class="health__label">${label}<`;
  return new RegExp(pattern, "u").exec(html)?.groups?.kind;
}

describe("first-run dashboard", () => {
  test("health band links every item to its settings section when unconfigured", async () => {
    const harness = bootDashboard();
    const html = await getDashboard(harness.app);

    expect(html).toContain('href="/settings?section=metadata"');
    expect(html).toContain("key missing");
    expect(html).toContain('href="/settings?section=root-folders"');
    expect(html).toContain("none set");
    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=download-clients">0</a>',
    );
    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=indexers">0</a>',
    );
  });

  test("health band keeps linking every item once configured", async () => {
    const harness = bootDashboard();
    harness.settings.set("metadata.tmdbApiKey", "fake-key");
    harness.library.addRootFolder("movies", "/fake/library/movies");
    harness.indexers.add({
      name: "Fake Indexer",
      url: "http://fake",
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "movies",
      rateLimitMs: 0,
    });
    harness.downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const html = await getDashboard(harness.app);

    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=metadata">configured</a>',
    );
    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=root-folders">1</a>',
    );
    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=download-clients">1</a>',
    );
    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=indexers">1, not checked yet</a>',
    );
  });

  test("health band is neutral until a check has worked", async () => {
    const harness = bootDashboard();
    harness.settings.set("metadata.tmdbApiKey", "fake-key");
    const { id } = harness.indexers.add({
      name: "Fake Indexer",
      url: "http://fake",
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "movies",
      rateLimitMs: 0,
    });
    let html = await getDashboard(harness.app);
    expect(dot(html, "TMDB metadata")).toBe("unknown");
    expect(dot(html, "Indexers")).toBe("unknown");

    harness.indexers.setHealth(id, 0, true);
    html = await getDashboard(harness.app);
    expect(dot(html, "Indexers")).toBe("ok");
    expect(html).toContain("1, last check worked");

    harness.indexers.setHealth(id, 1, false);
    html = await getDashboard(harness.app);
    expect(dot(html, "Indexers")).toBe("warn");
    expect(html).toContain("1, last check failed");
  });

  test("onboarding sequences root folder, indexer, download client, then add buttons", async () => {
    const harness = bootDashboard();
    const html = await getDashboard(harness.app);

    expectOrder(html, [
      "Add a root folder",
      "Add an indexer",
      "Add a download client",
      "Add TV",
      "Add a movie",
    ]);
    expect(html).toContain('href="/settings?section=root-folders"');
    expect(html).toContain('href="/settings?section=indexers"');
    expect(html).toContain('href="/settings?section=download-clients"');
    expect(html).toContain('href="/tv/add"');
    expect(html).toContain('href="/movies/add"');
  });

  test("onboarding skips satisfied steps and leads with the next missing one", async () => {
    const harness = bootDashboard();
    harness.library.addRootFolder("movies", "/fake/library/movies");

    let html = await getDashboard(harness.app);
    expect(html).not.toContain("Add a root folder");
    expectOrder(html, ["Add an indexer", "Add a download client", "Add TV", "Add a movie"]);

    harness.indexers.add({
      name: "Fake Indexer",
      url: "http://fake",
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "movies",
      rateLimitMs: 0,
    });

    html = await getDashboard(harness.app);
    expect(html).not.toContain("Add a root folder");
    expect(html).not.toContain("Add an indexer");
    expectOrder(html, ["Add a download client", "Add TV", "Add a movie"]);

    harness.downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    html = await getDashboard(harness.app);
    expect(html).not.toContain("Add a root folder");
    expect(html).not.toContain("Add an indexer");
    expect(html).not.toContain("Add a download client");
    expectOrder(html, ["Add TV", "Add a movie"]);
  });

  test("wanted stats split per enabled module and count episodes, and link to what is wanted", async () => {
    const harness = bootDashboard();
    seedWantedItem(harness.library, "tv", "Wanted Show", "wanted-tv-1");
    seedWantedItem(harness.library, "movies", "Wanted Film", "wanted-movie-1");
    seedWantedItem(harness.library, "movies", "Second Wanted Film", "wanted-movie-2");

    const html = await getDashboard(harness.app);
    expect(html).toContain("Wanted episodes");
    expect(html).toContain('href="/wanted?kind=tv"');
    expect(html).toContain("Wanted movies");
    expect(html).toContain('href="/wanted?kind=movies"');
    expect(html).toContain('stat__value">3</span>');
    expect(html).toContain('stat__value">2</span>');
    expect(html).not.toContain("View calendar");
  });

  test("shows activity before the counts, and each count as one link", async () => {
    const harness = bootDashboard();
    seedWantedItem(harness.library, "movies", "Wanted Film", "order-movie-1");

    const html = await getDashboard(harness.app);

    expectOrder(html, [
      'id="queue-title"',
      'id="history-title"',
      'id="upcoming-title"',
      'class="stat-grid"',
      'id="contact-roll-title"',
    ]);
    expect(html).toContain(
      '<a class="stat" href="/movies"><span class="stat__label">Movies</span><span class="stat__value">1</span></a><a class="stat" href="/wanted?kind=movies"><span class="stat__label">Wanted movies</span><span class="stat__value">1</span></a>',
    );
    expect(html).toContain(
      '<a class="stat" href="/queue"><span class="stat__label">Downloading</span><span class="stat__value" data-queue-count="downloading">0</span></a>',
    );
  });

  test("movies-only dashboard shows only the wanted-movies stat", async () => {
    const { db } = createTestDatabase("cevarr-dashboard-wanted-movies-only-");
    databases.push(db);
    runMigrations(db, loadCoreMigrations());
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const settings = createSettingsService(db, APP_SETTINGS);
    const library = createLibraryRepository(db);
    const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["movies"] });
    const app = createApp({ db, logger, version: "0.1.0" });
    app.use(
      withShellRoutes(app, {
        db,
        logger,
        settings,
        downloadsService: testDownloadsService(db, settings, logger),
        metadata: {} as never,
        nav: registry.nav,
        modules: registry.modules,
      }),
    );
    seedWantedItem(library, "movies", "Wanted Film", "wanted-movie-only-1");

    const html = await getDashboard(app);
    expect(html).toContain("Wanted movies");
    expect(html).toContain('href="/wanted?kind=movies"');
    expect(html).toContain('stat__value">1</span>');
    expect(html).not.toContain("Wanted episodes");
    expect(html).not.toContain('href="/wanted?kind=tv"');
  });

  test("wanted library lists show the counted wanted items", async () => {
    const harness = bootAllModules();
    seedWantedItem(harness.library, "tv", "Wanted Show", "wanted-badge-tv-1");
    seedWantedItem(harness.library, "movies", "Wanted Film", "wanted-badge-movie-1");

    const tvResponse = await harness.app.handle(new Request("http://localhost/tv?filter=wanted"));
    expect(tvResponse.status).toBe(200);
    expect(await tvResponse.text()).toContain("Wanted Show");

    const moviesResponse = await harness.app.handle(
      new Request("http://localhost/movies?filter=wanted"),
    );
    expect(moviesResponse.status).toBe(200);
    expect(await moviesResponse.text()).toContain("Wanted Film");
  });
});

function attentionBand(html: string): string {
  return /<section class="card attention"[\s\S]*?<\/section>/u.exec(html)?.[0] ?? "";
}

function seedDownload(
  downloads: ReturnType<typeof createDownloadRepository>,
  title: string,
  status: "downloading" | "failed",
): void {
  downloads.createDownload({
    itemId: null,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: title,
    clientId: `hash-${title}`,
    category: "movies",
    status,
    size: 0,
  });
}

function seedClient(
  downloads: ReturnType<typeof createDownloadRepository>,
  enabled: boolean,
): void {
  downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled,
  });
}

function seedIndexer(
  indexers: ReturnType<typeof createIndexerRegistry>,
  name: string,
  enabled: boolean,
): number {
  return indexers.add({
    name,
    url: "http://fake",
    apiKey: null,
    enabled,
    priority: 1,
    mediaScope: "movies",
    rateLimitMs: 0,
  }).id;
}

describe("dashboard problems", () => {
  test("no attention band when nothing is wrong", async () => {
    const harness = bootDashboard();
    seedClient(harness.downloads, true);
    seedDownload(harness.downloads, "Fine Release", "downloading");
    harness.indexers.setHealth(seedIndexer(harness.indexers, "Healthy", true), 0, true);

    expect(await getDashboard(harness.app)).not.toContain("Needs attention");
  });

  test("an unconfigured install has no attention band", async () => {
    expect(await getDashboard(bootDashboard().app)).not.toContain("Needs attention");
  });

  test("the band opens the page and links each problem to its fix", async () => {
    const harness = bootDashboard();
    seedClient(harness.downloads, false);
    seedDownload(harness.downloads, "Broken One", "failed");
    seedDownload(harness.downloads, "Broken Two", "failed");
    harness.indexers.setHealth(seedIndexer(harness.indexers, "Once <b>", true), 1, false);
    harness.indexers.setHealth(seedIndexer(harness.indexers, "Often", true), 3, false);
    harness.indexers.setHealth(seedIndexer(harness.indexers, "Switched Off", false), 4, false);

    const html = await getDashboard(harness.app);
    const band = attentionBand(html);

    expectOrder(html, ["Needs attention", 'class="stat-grid"']);
    expect(band).toContain("2 downloads failed");
    expect(band).toContain('href="/queue?status=failed"');
    expect(band).toContain("No download client is enabled");
    expect(band).toContain('href="/settings?section=download-clients"');
    expect(band).toContain("Indexer Once &lt;b&gt; failed its last test");
    expect(band).toContain("Indexer Often has failed 3 times in a row");
    expect(band).toContain('href="/settings?section=indexers"');
    expect(band).not.toContain("Switched Off");
  });

  test("the queue card keeps failed downloads ahead of newer ones", async () => {
    const harness = bootDashboard();
    seedClient(harness.downloads, true);
    seedDownload(harness.downloads, "Old Failure", "failed");
    harness.db.run("UPDATE downloads SET grabbed_at = '2000-01-01T00:00:00.000Z'");
    for (const number of [1, 2, 3, 4, 5, 6]) {
      seedDownload(harness.downloads, `Newer ${String(number)}`, "downloading");
    }

    const html = await getDashboard(harness.app);
    const card = html.slice(html.indexOf('id="queue-title"'), html.indexOf('id="upcoming-title"'));

    expect(card).toContain("Old Failure");
    expectOrder(card, ["Old Failure", "Newer"]);
  });

  test("an air date keeps its day in a time zone west of UTC", async () => {
    const harness = bootDashboard();
    harness.settings.set("general.timezone", "America/New_York");
    const airs = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    addSeries(harness.library, "Western Show", [airs.toISOString().slice(0, 10)]);

    const html = await getDashboard(harness.app);
    const card = html.slice(html.indexOf('id="upcoming-title"'));

    const shown = new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    }).format(airs);
    expect(card).toContain(`<span class="list__meta">${shown}</span>`);
  });

  test("an upcoming episode links to its row on the series page", async () => {
    const harness = bootDashboard();
    const airs = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const show = addSeries(harness.library, "Soon Show", [airs.toISOString().slice(0, 10)]);
    const [episode] = harness.library.findEpisodesBySeries(show.id);

    const html = await getDashboard(harness.app);
    const card = html.slice(html.indexOf('id="upcoming-title"'));

    expect(card).toContain(
      `href="/tv/${String(show.id)}?season=${String(episode?.seasonId)}#episode-${String(episode?.id)}"`,
    );
  });

  test("the system card does not count or pass a disabled client", async () => {
    const harness = bootDashboard();
    seedClient(harness.downloads, false);

    const html = await getDashboard(harness.app);

    expect(html).toContain(
      '<a class="health__value--link" href="/settings?section=download-clients">0</a>',
    );
    expect(html).toMatch(
      /health__dot--warn"[^>]*><\/span>\s*<span class="health__label">Download clients/u,
    );
  });
});

describe("dashboard words", () => {
  test("a failed download gives the last reason from history, or says there is none", async () => {
    const { app, library, downloads } = bootDashboard();
    seedClient(downloads, true);
    seedWantedItem(library, "movies", "Film", "1");
    const itemId = library.findItems({ module: "movies", limit: 1, offset: 0 }).items[0]?.id ?? 0;
    for (const releaseTitle of ["Film.2020.1080p", "Silent.2020.1080p"]) {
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
      });
    }
    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "failure",
      data: { releaseTitle: "Film.2020.1080p", reason: "connect ECONNREFUSED" },
    });

    const html = await getDashboard(app);

    expect(html).toContain("Connection refused. Check that the service is running");
    expect(html).toContain("No reason recorded");
    expect(html).toContain(
      '<p class="release-name release-name--line" title="Film.2020.1080p">Film.2020.1080p</p>',
    );
  });

  test("an entry without an item reads as on the History page", async () => {
    const { app, downloads } = bootDashboard();
    downloads.createHistory({
      itemId: null,
      episodeId: null,
      eventType: "undone",
      data: { what: "a monitoring change for 2 items <b>" },
    });

    const html = await getDashboard(app);

    expect(html).toContain(
      '<span class="list__title">Undid a monitoring change for 2 items &lt;b&gt;</span>',
    );
    expect(html).not.toContain(">Undone<");
  });
});
