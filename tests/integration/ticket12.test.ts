/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createScheduler,
  createSeenReleases,
  createSettingsService,
  createTmdbClient,
  loadConfig,
} from "../../src/core";
import type { AppConfig, Logger, ModuleContext } from "../../src/core";
import { ALL_MODULES } from "../../src/modules";
import { tvModule } from "../../src/modules/tv/manifest";
import { createJobHandlers } from "../../src/core/job-handlers";
import { jobsSettings } from "../../src/ui/routes/settings";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { withShellRoutes } from "../../src/ui/routes";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function discardLogLine(): void {
  // no-op
}

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

interface ReleaseLike {
  readonly title: string;
  readonly size: number;
  readonly seeders: number;
  readonly leechers: number;
  readonly infohash: string | null;
  readonly guid: string | null;
  readonly indexer: string;
  readonly category: string | null;
  readonly publishDate: string | null;
  readonly link: string | null;
}

interface IndexerProbe {
  readonly enabledIds: number[];
  readonly adapters: Map<
    number,
    {
      readonly supports: () => boolean;
      readonly rssFeed: () => Promise<readonly ReleaseLike[]>;
    }
  >;
}

function buildContext(db: Database): {
  context: ModuleContext;
  probe: IndexerProbe;
} {
  const logger = quietLogger();
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "fake-key", secret: true },
    { key: "downloads.defaultClient", default: "1" },
    { key: "imports.mode", default: "hardlink" },
    { key: "imports.template", default: "" },
  ]);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const seenReleases = createSeenReleases(db);

  const enabledIds: number[] = [];
  const adapters = new Map<
    number,
    {
      readonly supports: () => boolean;
      readonly rssFeed: () => Promise<readonly ReleaseLike[]>;
    }
  >();

  const indexers = {
    enabled: (): readonly { id: number }[] => enabledIds.map((id) => ({ id })),
    adapterFor: (id: number) => adapters.get(id),
    search: async (): Promise<[]> => [],
  } as unknown as ModuleContext["indexers"];

  const metadata = {
    getSeries: async (): Promise<unknown> => ({
      id: "123",
      name: "The Last of Us",
      firstAirDate: "2023-01-15",
      overview: "",
      posterPath: "",
      seasons: [],
    }),
  } as unknown as ModuleContext["metadata"];

  const context: ModuleContext = {
    db,
    grabDecision: testGrabDecision(db),
    config: {} as never,
    logger,
    settings,
    metadata,
    library,
    indexers,
    releases,
    downloads,
    downloadsService,
    importPipeline,
    seenReleases,
  };

  return {
    context,
    probe: { enabledIds, adapters },
  };
}

describe("ticket 12: RSS sync and backlog", () => {
  test("backlog search returns empty stats with no indexers", async () => {
    const database = createTestDatabase("cevarr-t12-backlog-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const { context } = buildContext(database.db);

    const rootFolder = context.library.addRootFolder(
      "tv",
      nodePath.join(tmpdir(), "cevarr-t12-library"),
    );
    const series = context.library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Last of Us",
      sortTitle: "The Last of Us",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "123",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    context.library.upsertSeries(series.id, {
      itemId: series.id,
      network: "",
      firstAirDate: "2023-01-15",
      status: "",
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
              title: "Pilot",
              airDate: "2023-01-15",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
            },
          ],
        },
      ],
    });

    const handlers = createJobHandlers();
    const stats = await handlers.backlogSearch(context);
    expect(stats.itemsSearched).toBe(1);
    expect(stats.releasesFound).toBe(0);
    expect(stats.grabbed).toBe(0);
  });

  test("metadata refresh returns items refreshed count", async () => {
    const database = createTestDatabase("cevarr-t12-metadata-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const { context } = buildContext(database.db);

    context.library.addRootFolder("tv", nodePath.join(tmpdir(), "cevarr-t12-library"));
    context.library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Last of Us",
      sortTitle: "The Last of Us",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "123",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });

    const refresh = tvModule.jobs.find((job) => job.name === "tv.metadata-refresh");
    const stats = await refresh?.handler(context);
    expect(stats?.itemsRefreshed).toBe(1);
  });

  test("rss sync grabs a new release matching a monitored series", async () => {
    const database = createTestDatabase("cevarr-t12-rss-grab-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const { context, probe } = buildContext(database.db);

    context.library.addRootFolder("tv", nodePath.join(tmpdir(), "cevarr-t12-library"));
    const item = context.library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Last of Us",
      sortTitle: "The Last of Us",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "123",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });

    context.library.upsertSeries(item.id, {
      itemId: item.id,
      network: "",
      firstAirDate: "2023-01-15",
      status: "",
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
              title: "Pilot",
              airDate: "2023-01-15",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
            },
          ],
        },
      ],
    });

    context.downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    context.settings.set("downloads.defaultClient", "1");

    const adapterId = 1;
    database.db
      .prepare(
        `INSERT INTO indexers (id, name, url, api_key, enabled, priority, media_scope, rate_limit_ms, consecutive_failures, last_tested_at, last_test_ok, categories, search_modes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        adapterId,
        "Fake",
        "http://fake",
        null,
        1,
        1,
        "tv",
        0,
        0,
        null,
        null,
        JSON.stringify([]),
        JSON.stringify([]),
        new Date().toISOString(),
        new Date().toISOString(),
      );
    probe.enabledIds.push(adapterId);
    probe.adapters.set(adapterId, {
      supports: (): boolean => true,
      rssFeed: async (): Promise<readonly ReleaseLike[]> => [
        {
          title: "The Last of Us S01E01 1080p WEB-DL",
          size: 1_000_000,
          seeders: 10,
          leechers: 0,
          infohash: null,
          guid: "rss-guid-1",
          indexer: "Fake",
          category: null,
          publishDate: null,
          link: "magnet:?xt=urn:btih:fake",
        },
      ],
    });

    // Mock qBittorrent addTorrent so no real network is used.
    const originalFetch = globalThis.fetch;
    let addTorrentCalled = false;
    globalThis.fetch = (async (_input: unknown): Promise<Response> => {
      const url = _input instanceof Request ? _input.url : String(_input);
      if (url.includes("/api/v2/auth/login")) {
        return new Response("OK", {
          status: 200,
          headers: { "set-cookie": "SID=fake-session-id" },
        });
      }
      if (url.includes("/api/v2/torrents/add")) {
        addTorrentCalled = true;
        return new Response("fake-hash", { status: 200 });
      }
      return new Response("not mocked", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const handlers = createJobHandlers();
    const stats = await handlers.rssSync(context);
    expect(stats.indexersPolled).toBe(1);
    expect(stats.releasesSeen).toBe(1);
    expect(stats.newReleases).toBe(1);
    expect(stats.grabbed).toBe(1);
    expect(addTorrentCalled).toBe(true);

    // Second run should dedupe via seen_releases.
    const stats2 = await handlers.rssSync(context);
    expect(stats2.skippedSeen).toBe(1);
    expect(stats2.grabbed).toBe(0);

    const downloads = context.downloads.listDownloads({ itemId: item.id });
    expect(downloads.length).toBe(1);
    expect(downloads[0]?.status).toBe("grabbed");

    globalThis.fetch = originalFetch;
  });
});

function jobTestConfig(directory: string): AppConfig {
  const config = loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } });
  return { ...config, modules: ["tv"] };
}

function bootAppWithJobs(): { app: ReturnType<typeof createApp>; db: TestDatabase["db"] } {
  const database = createTestDatabase("cevarr-t12-jobs-ui-");
  databases.push(database);

  const logger = quietLogger();
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "fake-key", secret: true },
    { key: "downloads.defaultClient", default: "1" },
    { key: "imports.mode", default: "hardlink" },
    { key: "imports.template", default: "" },
  ]);
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv"] });
  const config = jobTestConfig(database.directory);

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
  const seenReleases = createSeenReleases(database.db);

  const moduleContext: ModuleContext = {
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
    seenReleases,
  };

  const app = createApp({ db: database.db, logger, version: "0.1.0" });

  const scheduler = createScheduler({ db: database.db, logger });
  for (const job of registry.jobs) {
    scheduler.register(job);
  }

  app.use(
    withShellRoutes(app, {
      db: database.db,
      logger,
      settings,
      downloadsService,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
      jobs: {
        list: () =>
          scheduler
            .list()
            .map((job) => ({ name: job.name, label: job.label, intervalMs: job.intervalMs })),
        isRunning: scheduler.isRunning,
        run: async (jobName: string) => scheduler.run(jobName, moduleContext),
        listRuns: scheduler.listRuns,
      },
    }),
  );

  for (const manifest of registry.modules) {
    app.use(manifest.routes(moduleContext));
  }

  return { app, db: database.db };
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`));
}

async function postForm(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      body: new URLSearchParams(),
    }),
  );
}

describe("ticket 12: Jobs UI", () => {
  test("jobs page lists registered jobs and recent runs", async () => {
    const { app } = bootAppWithJobs();

    const response = await getHtml(app, "/settings?section=jobs");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("tv.rss-sync");
    expect(html).toContain("tv.backlog-search");
    expect(html).toContain("Never");
    expect(html).toContain("Run now");
  });

  test("manual run trigger creates a job run record", async () => {
    const { app, db } = bootAppWithJobs();

    await postForm(app, "/settings/jobs/tv.backlog-search/run");

    const response = await getHtml(app, "/settings?section=jobs");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("tv.backlog-search");

    const runs = db
      .prepare("SELECT id, job_name, status FROM job_runs ORDER BY id DESC LIMIT 1")
      .get() as { id: number; job_name: string; status: string } | undefined;
    expect(runs).toBeDefined();
    expect(runs?.job_name).toBe("tv.backlog-search");
    expect(runs?.status).toBe("success");
  });
});

describe("manual run messages", () => {
  test("name the job as the table does", async () => {
    const { app } = bootAppWithJobs();

    const response = await postForm(app, "/settings/jobs/tv.backlog-search/run");

    expect(decodeURIComponent(response.headers.get("set-cookie") ?? "")).toContain(
      String.raw`\"TV: search for wanted items\" started.`,
    );
  });
});

describe("job names", () => {
  test("every job a module defines has a name in words", () => {
    const jobs = ALL_MODULES.flatMap((manifest) => manifest.jobs);

    expect(jobs.filter((job) => job.label === undefined)).toEqual([]);
    expect(new Set(jobs.map((job) => job.label)).size).toBe(jobs.length);
  });
});

describe("jobs table wording", () => {
  const html = jobsSettings({
    list: () => [
      { name: "downloads.poll", label: "Downloads: check progress", intervalMs: 10_000 },
      { name: "a.minutes", intervalMs: 15 * 60_000 },
      { name: "a.hourly", intervalMs: 3_600_000 },
      { name: "a.daily", intervalMs: 86_400_000 },
      { name: "a.odd", intervalMs: 90_000 },
    ],
    isRunning: () => false,
    listRuns: () => [
      {
        jobName: "downloads.poll",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
        status: "failed",
        error: "<img src=x onerror=alert(1)>",
      },
    ],
  } as unknown as Parameters<typeof jobsSettings>[0]);

  test("cadence is said in words", () => {
    for (const words of [
      "every 10 seconds",
      "every 15 minutes",
      "hourly",
      "daily",
      "every 90 seconds",
    ]) {
      expect(html).toContain(`<td>${words}</td>`);
    }
  });

  test("a job reads in words, with its internal name beneath", () => {
    expect(html).toMatch(
      /Downloads: check progress\s*<span class="table__sub">downloads\.poll<\/span>/u,
    );
    expect(html).toContain('<td class="table__mono">a.daily</td>');
  });

  test("each job shows its last run and the result", () => {
    expect(html).toMatch(/data-badge-status="failed">[^<]*<\/span>\s*<span class="table__sub">/u);
  });

  test("running a job now is a quiet button", () => {
    expect(html).toContain("button button--small button--ghost");
    expect(html).not.toContain("button--primary");
  });

  test("idle is neutral, not a warning", () => {
    expect(html).toContain('<span class="badge badge--neutral" data-badge-status="idle">');
  });

  test("a run error is escaped", () => {
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
