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

function bootMovies(): { app: ReturnType<typeof createApp>; db: TestDatabase["db"] } {
  const database = createTestDatabase("cevarr-movies-routes-");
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
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["movies"] });
  const config = testConfig(database.directory, ["movies"]);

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

  return { app, db: database.db };
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  const response = await app.handle(new Request(`http://localhost${path}`));
  return response;
}

describe("movies routes", () => {
  test("library list renders", async () => {
    const { app } = bootMovies();
    const response = await getHtml(app, "/movies");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Movies");
  });

  test("list, detail, edit, delete flow", async () => {
    const { app, db } = bootMovies();
    const library = createLibraryRepository(db);

    const item = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "Matrix, The",
      year: 1999,
      overview: "A hacker learns the truth.",
      posterPath: "/poster.jpg",
      provider: "tmdb",
      providerId: "278",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });
    library.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 136,
      releaseDate: "1999-03-31",
      studio: "Warner Bros.",
      certification: "R",
    });

    // List
    const list = await getHtml(app, "/movies");
    const listHtml = await list.text();
    expect(listHtml).toContain("The Matrix");

    // Detail
    const detail = await getHtml(app, `/movies/${item.id}`);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("The Matrix");
    expect(detailHtml).toContain("1999");
    expect(detailHtml).toContain("Warner Bros.");
    expect(detailHtml).toContain('src="/posters/w342/poster.jpg"');
    expect(detailHtml).toMatch(/aria-label="Breadcrumb">\s*<a class="back-link" href="\/movies">\s*Movies\s*<\/a>/u);
    expect(detailHtml).not.toContain("/ ID ");

    // Edit
    const edit = await getHtml(app, `/movies/${item.id}/edit`);
    const editHtml = await edit.text();
    expect(editHtml).toContain("Edit movie");
    expect(editHtml).toContain("The Matrix");

    // Update
    const update = await app.handle(
      new Request(`http://localhost/movies/${item.id}/edit`, {
        method: "POST",
        body: new URLSearchParams({
          monitor: "false",
          rootFolderId: "",
          qualityProfileId: "",
        }),
      }),
    );
    expect(update.status).toBe(303);
    const row = library.findItemById(item.id);
    expect(row?.monitor).toBe(false);

    // Delete
    const deleted = await app.handle(
      new Request(`http://localhost/movies/${item.id}/delete`, {
        method: "POST",
        body: new URLSearchParams({ deleteFiles: "off" }),
      }),
    );
    expect(deleted.status).toBe(303);
    expect(library.findItemById(item.id)).toBeNull();
  });

  test("list filters and paginates", async () => {
    const { app, db } = bootMovies();
    const library = createLibraryRepository(db);

    for (let i = 1; i <= 5; i += 1) {
      library.upsertItem({
        module: "movies",
        type: "movie",
        title: `Movie ${i}`,
        sortTitle: `Movie ${i}`,
        year: 2000 + i,
        overview: "",
        posterPath: "",
        provider: "tmdb",
        providerId: String(i),
        // Unmonitored without a file is missing, monitored is wanted.
        monitor: i % 2 === 0,
        rootFolderId: null,
        folderPath: "",
      });
    }

    const first = await getHtml(app, "/movies?filter=missing");
    const firstHtml = await first.text();
    expect(firstHtml).toContain("Movie 1");
    expect(firstHtml).toContain("Movie 3");
    expect(firstHtml).toContain("Movie 5");
    expect(firstHtml).not.toContain("Movie 2");

    const wanted = await getHtml(app, "/movies?filter=wanted");
    const wantedHtml = await wanted.text();
    expect(wantedHtml).toContain("Movie 2");
    expect(wantedHtml).not.toContain("Movie 1");

    const second = await getHtml(app, "/movies?offset=2");
    const secondHtml = await second.text();
    expect(secondHtml).toContain("Movie 3");
  });
});
