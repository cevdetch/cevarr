/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { Logger } from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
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

function boot(): {
  readonly app: ReturnType<typeof createApp>;
  readonly db: Database;
} {
  const database = createTestDatabase("cevarr-a11y-");
  databases.push(database);
  const { db } = database;
  const logger = quietLogger();
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  runMigrations(db, loadCoreMigrations());
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: ["tv", "movies"],
  });
  const config = loadConfig({ cwd: database.directory, env: { CEVARR_DATA_DIR: "." } });
  const metadata = createTmdbClient({ db, settings, logger });
  const library = createLibraryRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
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
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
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
        db,
        grabDecision: testGrabDecision(db),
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
        seenReleases: createSeenReleases(db),
      }),
    );
  }
  app.use(downloadsRoutes({ logger, settings, library, downloads, downloadsService }));

  const tvFolder = library.addRootFolder("tv", "/data/media/tv");
  const movieFolder = library.addRootFolder("movies", "/data/media/movies");
  const series = library.upsertItem({
    module: "tv",
    type: "series",
    title: "The Bear",
    sortTitle: "The Bear",
    year: 2022,
    overview: "A chef returns home.",
    posterPath: "",
    provider: "tmdb",
    providerId: "a11y-tv",
    monitor: true,
    rootFolderId: tvFolder.id,
    folderPath: "",
  });
  library.upsertSeries(series.id, {
    itemId: series.id,
    network: "FX",
    firstAirDate: "2022-06-23",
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
            title: "System",
            airDate: "2026-12-10",
            overview: "",
            stillPath: "",
            monitored: true,
          },
        ],
      },
    ],
  });
  const movie = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "The Matrix",
    sortTitle: "The Matrix",
    year: 1999,
    overview: "A hacker learns the truth.",
    posterPath: "",
    provider: "tmdb",
    providerId: "a11y-movie",
    monitor: true,
    rootFolderId: movieFolder.id,
    folderPath: "",
  });
  library.upsertMovie(movie.id, {
    itemId: movie.id,
    runtime: 136,
    releaseDate: "1999-03-31",
    studio: "Warner Bros.",
    certification: "R",
  });

  return { app, db };
}

function duplicateIds(html: string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const match of html.matchAll(/\bid="(?<id>[^"]+)"/gu)) {
    const id = match.groups?.id ?? "";
    if (seen.has(id)) {
      duplicates.add(id);
    }
    seen.add(id);
  }
  return [...duplicates];
}

function unlabelledControls(html: string): string[] {
  const problems: string[] = [];
  for (const match of html.matchAll(/<(?<tag>input|select|textarea)\b(?<attrs>[^>]*)>/gu)) {
    const tag = match.groups?.tag ?? "";
    const attributes = match.groups?.attrs ?? "";
    if (tag === "input") {
      const type = /type="(?<type>[^"]*)"/u.exec(attributes)?.groups?.type ?? "text";
      if (["hidden", "submit", "button", "reset", "checkbox", "radio", "file"].includes(type)) {
        continue;
      }
    }
    const id = /\bid="(?<id>[^"]+)"/u.exec(attributes)?.groups?.id;
    if (id === undefined) {
      problems.push(`<${tag}> without id: ${attributes.trim()}`);
      continue;
    }
    if (!html.includes(`for="${id}"`)) {
      problems.push(`<${tag} id="${id}"> without matching label`);
    }
  }
  return problems;
}

const PAGES = [
  "/",
  "/calendar",
  "/calendar?view=month",
  "/queue",
  "/history",
  "/settings",
  "/settings?section=metadata",
  "/settings?section=indexers",
  "/settings?section=download-clients",
  "/settings?section=quality-profiles",
  "/settings?section=root-folders",
  "/settings?section=jobs",
  "/settings?section=blocklist",
  "/settings?section=modules",
  "/settings?section=about",
  "/scan",
  "/search?q=Bear",
  "/tv",
  "/tv/1",
  "/tv/1/edit",
  "/tv/1/search",
  "/tv/1/import",
  "/tv/1/delete",
  "/tv/add",
  "/movies",
  "/movies/2",
  "/movies/2/edit",
  "/movies/2/search",
  "/movies/2/import",
  "/movies/2/delete",
  "/movies/add",
] as const;

describe("page accessibility contract", () => {
  test.each(PAGES)("%s has one h1, a main landmark and unique ids", async (path) => {
    const { app } = boot();
    const response = await app.handle(
      new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain('<html lang="en"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('class="skip-link"');
    expect(html).toContain('id="content"');
    expect(html.match(/<h1\b/gu)?.length ?? 0).toBe(1);
    expect(html).toContain("<main");
    expect(duplicateIds(html)).toEqual([]);
  });

  test.each(PAGES)("%s labels its controls", async (path) => {
    const { app } = boot();
    const response = await app.handle(
      new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
    );
    const html = await response.text();
    expect(unlabelledControls(html)).toEqual([]);
  });
});
