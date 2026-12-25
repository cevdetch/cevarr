/* eslint-disable import/max-dependencies -- the test wires the services under test */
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

function bootModules(activeIds: readonly string[]): { app: ReturnType<typeof createApp> } {
  const database = createTestDatabase("cevarr-modules-");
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
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds });
  const config = testConfig(database.directory, activeIds);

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

  return { app };
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  const response = await app.handle(new Request(`http://localhost${path}`));
  return response;
}

describe("module activation", () => {
  test("boots both modules: routes and navigation mount", async () => {
    const { app } = bootModules(["tv", "movies"]);

    const tv = await getHtml(app, "/tv");
    expect(tv.status).toBe(200);
    const tvHtml = await tv.text();
    expect(tvHtml).toContain("Add a series");

    const movies = await getHtml(app, "/movies");
    expect(movies.status).toBe(200);
    const moviesHtml = await movies.text();
    expect(moviesHtml).toContain("Movies");

    const home = await getHtml(app, "/");
    const homeHtml = await home.text();
    const tvNav = homeHtml.indexOf('href="/tv"');
    const moviesNav = homeHtml.indexOf('href="/movies"');
    expect(moviesNav).toBeGreaterThan(-1);
    expect(tvNav).toBeGreaterThan(moviesNav);

    expect(tvHtml).toContain('href="/movies"');
    expect(moviesHtml).toContain('href="/tv"');
  });

  test("boots only movies: TV route is 404 and TV navigation is absent", async () => {
    const { app } = bootModules(["movies"]);

    const movies = await getHtml(app, "/movies");
    expect(movies.status).toBe(200);

    const tv = await getHtml(app, "/tv");
    expect(tv.status).toBe(404);

    const home = await getHtml(app, "/");
    const homeHtml = await home.text();
    expect(homeHtml).toContain('href="/movies"');
    expect(homeHtml).not.toContain('href="/tv"');
  });

  test("boots with no active modules", async () => {
    const { app } = bootModules([]);

    const home = await getHtml(app, "/");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).not.toContain('href="/tv"');
    expect(html).not.toContain('href="/movies"');

    const tv = await getHtml(app, "/tv");
    expect(tv.status).toBe(404);
    const movies = await getHtml(app, "/movies");
    expect(movies.status).toBe(404);
  });

  test("settings lists active modules and the restart requirement", async () => {
    const { app } = bootModules(["tv", "movies"]);

    const response = await getHtml(app, "/settings?section=modules");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-module-id="tv"');
    expect(html).toContain('data-module-id="movies"');
    expect(html).toContain("cevarr.config.json");
    expect(html).toMatch(/restart/iu);
  });

  test("settings lists only active modules", async () => {
    const { app } = bootModules(["movies"]);

    const response = await getHtml(app, "/settings?section=modules");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-module-id="movies"');
    expect(html).not.toContain('data-module-id="tv"');
  });
});
