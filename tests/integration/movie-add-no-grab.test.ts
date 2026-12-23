import { afterEach, describe, expect, test } from "bun:test";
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
  type AppConfig,
} from "../../src/core";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { ALL_MODULES } from "../../src/modules";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const FAKE_TMDB_MOVIE = {
  id: "278",
  title: "The Matrix",
  year: 1999,
  overview: "A hacker learns the truth.",
  posterPath: "/poster.jpg",
  runtime: 136,
  releaseDate: "1999-03-31",
  studio: "Warner Bros.",
  certification: "R",
};

const fakeFetch = (async (_input: Request | URL | string): Promise<Response> => {
  const urlString = _input instanceof Request ? _input.url : String(_input);
  if (urlString.includes("/search/movie")) {
    return new Response(
      JSON.stringify({
        results: [
          {
            id: FAKE_TMDB_MOVIE.id,
            title: FAKE_TMDB_MOVIE.title,
            release_date: `${FAKE_TMDB_MOVIE.year}-03-31`,
            overview: FAKE_TMDB_MOVIE.overview,
            poster_path: FAKE_TMDB_MOVIE.posterPath,
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (urlString.includes("/movie/")) {
    return new Response(
      JSON.stringify({
        id: FAKE_TMDB_MOVIE.id,
        title: FAKE_TMDB_MOVIE.title,
        release_date: FAKE_TMDB_MOVIE.releaseDate,
        overview: FAKE_TMDB_MOVIE.overview,
        poster_path: FAKE_TMDB_MOVIE.posterPath,
        runtime: FAKE_TMDB_MOVIE.runtime,
        credits: { production_companies: [{ name: FAKE_TMDB_MOVIE.studio }] },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return new Response("not found", { status: 404 });
}) as unknown as typeof globalThis.fetch;

function testConfig(directory: string, activeIds: readonly string[]): AppConfig {
  const config = loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } });
  return { ...config, modules: activeIds };
}

function bootMoviesWithoutIndexer(): ReturnType<typeof createApp> {
  const database = createTestDatabase("cevarr-movie-add-no-grab-");
  databases.push(database);

  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(database.db, APP_SETTINGS);
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["movies"] });
  const config = testConfig(database.directory, ["movies"]);

  runMigrations(database.db, loadCoreMigrations());
  settings.set("metadata.tmdbApiKey", "fake-key");

  const metadata = createTmdbClient({
    db: database.db,
    settings,
    logger,
    fetch: fakeFetch,
  });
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

  return app;
}

async function postConfigure(
  app: ReturnType<typeof createApp>,
  monitor: string,
): Promise<Response> {
  const form = new URLSearchParams({
    title: "The Matrix",
    year: "1999",
    monitor,
    rootFolderId: "",
    qualityProfileId: "",
  });
  return app.handle(
    new Request("http://localhost/movies/add/278/configure", { method: "POST", body: form }),
  );
}

function decodeFlash(response: Response): { type: string; message: string; action?: unknown } {
  const cookie = response.headers.get("set-cookie") ?? "";
  const encoded = cookie.split(";")[0]?.replace("cevarr_flash=", "") ?? "";
  return JSON.parse(decodeURIComponent(encoded)) as {
    type: string;
    message: string;
    action?: unknown;
  };
}

describe("movie add without a grab", () => {
  test("monitored add with no indexer flashes an error, never a success", async () => {
    const app = bootMoviesWithoutIndexer();

    const response = await postConfigure(app, "true");

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/movies");
    const flash = decodeFlash(response);
    expect(flash.type).toBe("error");
    expect(flash.message).toContain('Added "The Matrix", but no release was grabbed.');
    expect(flash.message).toContain("Add indexers and a download client in Settings");
    expect(flash.message).not.toContain("indexer down");
    expect(flash.action).toEqual({
      href: "/settings?section=indexers",
      label: "Open settings",
    });
  });

  test("unmonitored add still flashes success", async () => {
    const app = bootMoviesWithoutIndexer();

    const response = await postConfigure(app, "false");

    expect(response.status).toBe(303);
    const flash = decodeFlash(response);
    expect(flash.type).toBe("success");
    expect(flash.message).toBe('Added "The Matrix".');
    expect(flash.action).toBeUndefined();
  });
});
