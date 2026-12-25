/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import nodePath from "node:path";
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
  createWanted,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { AppConfig } from "../../src/core";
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

function quietLogger(): ReturnType<typeof createLogger> {
  return createLogger({ level: "error", sink: discardLogLine });
}

function testConfig(directory: string, activeIds: readonly string[]): AppConfig {
  const config = loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } });
  return { ...config, modules: activeIds };
}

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

const FAKE_RELEASE = {
  title: "The.Matrix.1999.1080p.BluRay.x264",
  size: 1_500_000_000,
  seeders: 42,
  leechers: 3,
  infohash: null,
  guid: null,
  indexer: "Fake Indexer",
  category: null,
  publishDate: "1999-03-31",
  link: "magnet:?xt=urn:btih:fakematrixhash",
};

const fetchMock = async (_input: unknown): Promise<Response> => {
  const url = _input instanceof Request ? _input.url : String(_input);
  if (url.includes("/api/v2/auth/login")) {
    return new Response("Ok.", { headers: { "set-cookie": "SID=fake-session-id" } });
  }
  if (url.includes("/api/v2/torrents/add")) {
    return new Response("fake-hash", { status: 200 });
  }
  return new Response("not mocked", { status: 404 });
};

const fakeFetch = (async (_input: Request | URL | string): Promise<Response> => {
  const body = JSON.stringify({
    results: [
      {
        id: FAKE_TMDB_MOVIE.id,
        title: FAKE_TMDB_MOVIE.title,
        release_date: `${FAKE_TMDB_MOVIE.year}-03-31`,
        overview: FAKE_TMDB_MOVIE.overview,
        poster_path: FAKE_TMDB_MOVIE.posterPath,
      },
    ],
  });
  const urlString = _input instanceof Request ? _input.url : String(_input);
  if (urlString.includes("/search/movie")) {
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }
  if (urlString.includes("/movie/")) {
    const detail = JSON.stringify({
      id: FAKE_TMDB_MOVIE.id,
      title: FAKE_TMDB_MOVIE.title,
      release_date: FAKE_TMDB_MOVIE.releaseDate,
      overview: FAKE_TMDB_MOVIE.overview,
      poster_path: FAKE_TMDB_MOVIE.posterPath,
      runtime: FAKE_TMDB_MOVIE.runtime,
      credits: { production_companies: [{ name: FAKE_TMDB_MOVIE.studio }] },
    });
    return new Response(detail, { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("not found", { status: 404 });
}) as unknown as typeof globalThis.fetch;

function bootMovies(tmdbFetch: typeof globalThis.fetch = fakeFetch): {
  app: ReturnType<typeof createApp>;
  db: TestDatabase["db"];
  library: ReturnType<typeof createLibraryRepository>;
  logger: ReturnType<typeof createLogger>;
  settings: ReturnType<typeof createSettingsService>;
  config: AppConfig;
  releases: ReturnType<typeof createReleasesRepository>;
  downloads: ReturnType<typeof createDownloadRepository>;
  downloadsService: ReturnType<typeof createDownloadService>;
} {
  const database = createTestDatabase("cevarr-movies-loop-");
  databases.push(database);

  const logger = quietLogger();
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "fake-key", secret: true },
    { key: "indexers.maxConcurrentSearches", default: "3" },
    { key: "indexers.searchTimeoutMs", default: "15000" },
    { key: "indexers.disableAfterFailures", default: "3" },
    { key: "indexers.resultCacheMs", default: "60000" },
    { key: "downloads.defaultClient", default: "1" },
    { key: "imports.mode", default: "hardlink" },
    { key: "imports.template", default: "" },
  ]);
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["movies"] });
  const config = testConfig(database.directory, ["movies"]);

  runMigrations(database.db, loadCoreMigrations());

  const metadata = createTmdbClient({
    db: database.db,
    settings,
    logger,
    fetch: tmdbFetch,
  });
  const library = createLibraryRepository(database.db);
  const indexers = createIndexerRegistry(database.db, logger, settings);
  const releases = createReleasesRepository(database.db);
  const downloads = createDownloadRepository(database.db);
  const importPipeline = createImportPipeline({
    db: database.db,
    downloads,
    library,
    settings,
  });
  const downloadsService = createDownloadService({
    db: database.db,
    downloads,
    library,
    releases,
    settings,
    logger,
    importPipeline,
  });

  indexers.add({
    name: "Fake Indexer",
    url: "http://fake",
    apiKey: null,
    enabled: true,
    priority: 1,
    mediaScope: "movies",
    rateLimitMs: 0,
  });

  // Register a default download client so grabs can route through it.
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

  return {
    app,
    db: database.db,
    library,
    logger,
    settings,
    config,
    releases,
    downloads,
    downloadsService,
  };
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`));
}

async function postForm(
  app: ReturnType<typeof createApp>,
  path: string,
  fields: Record<string, string>,
): Promise<Response> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value);
  }
  return app.handle(new Request(`http://localhost${path}`, { method: "POST", body: form }));
}

describe("failed TMDB search", () => {
  test.each([
    [
      "a rejected key",
      async (): Promise<Response> => new Response("", { status: 401 }),
      "TMDB did not accept the API key, or none is set.",
    ],
    [
      "an unreachable service",
      async (): Promise<Response> => {
        throw new TypeError("Unable to connect");
      },
      "TMDB could not be reached. Check the connection and try again.",
    ],
    [
      "a server error",
      async (): Promise<Response> => new Response("", { status: 500 }),
      "TMDB could not complete the search. Try again later.",
    ],
  ])("%s keeps the query and links to Metadata settings", async (_case, answer, message) => {
    const { app } = bootMovies(answer as unknown as typeof globalThis.fetch);

    const page = await getHtml(app, `/movies/add?query=${encodeURIComponent('Heat "95"')}`);
    const html = await page.text();

    expect(html).toContain(message);
    expect(html).toContain('value="Heat &quot;95&quot;"');
    expect(html).toContain('href="/settings?section=metadata"');
    expect(html).not.toContain("fake-key");
  });
});

describe("movies full loop", () => {
  test("add → search → grab → complete → import → available", async () => {
    const { app, db, library, logger, settings, releases, downloads, downloadsService } =
      bootMovies();

    // 1. Add movie: search results → configure → add.
    const addPage = await getHtml(app, "/movies/add?query=Matrix");
    const addHtml = await addPage.text();
    expect(addHtml).toContain("The Matrix");

    const configured = await postForm(app, "/movies/add/278/configure", {
      title: "The Matrix",
      year: "1999",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
    });
    expect(configured.status).toBe(303);

    const added = library.findItems({ module: "movies", type: "movie", limit: 10, offset: 0 });
    expect(added.total).toBe(1);
    const [addedItem] = added.items;
    expect(addedItem).toBeDefined();
    if (addedItem === undefined) {
      throw new Error("expected added movie item");
    }
    const itemId = addedItem.id;
    expect(createWanted({ db, settings }).statuses([itemId]).get(itemId)).toBe("wanted");
    expect(addedItem.monitor).toBe(true);

    // 2. Manual search → page loads with query pre-filled.
    const search = await getHtml(app, `/movies/${itemId}/search?query=Matrix`);
    const searchHtml = await search.text();
    expect(searchHtml).toMatch(/<h2 class="card__title visually-hidden">\s*The Matrix\s*<\/h2>/u);
    expect(searchHtml).toContain('value="Matrix"');
    expect(searchHtml).toContain(`class="back-link" href="/movies/${itemId}"`);

    // 3. Grab the release through the service-level grab.
    const { createMovieService } = await import("../../src/modules/movies/service");
    const service = createMovieService({
      db,
      grabDecision: testGrabDecision(db),
      logger,
      settings,
      metadata: createTmdbClient({
        db,
        settings,
        logger,
        fetch: fakeFetch,
      }),
      library,
      indexers: createIndexerRegistry(db, logger, settings),
      releases,
      downloads,
      downloadsService,
      importPipeline: createImportPipeline({
        db,
        downloads: createDownloadRepository(db),
        library,
        settings,
      }),
    });

    // Mock the qBittorrent addTorrent call so no real network is used.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await service.grabMovie({
      itemId,
      releaseTitle: FAKE_RELEASE.title,
      link: FAKE_RELEASE.link ?? "",
    });

    globalThis.fetch = originalFetch;

    expect(createWanted({ db, settings }).statuses([itemId]).get(itemId)).toBe("downloading");

    const downloadRows = createDownloadRepository(db).listDownloads({ itemId });
    expect(downloadRows.length).toBe(1);
    const [downloadRow] = downloadRows;
    expect(downloadRow).toBeDefined();
    if (downloadRow === undefined) {
      throw new Error("expected download row");
    }
    const downloadId = downloadRow.id;

    // 4. Complete the download: mark it completed.
    createDownloadRepository(db).updateDownload(downloadId, { status: "completed" });

    // 5. Import: need a root folder and a source file on disk.
    const rootFolder = library.addRootFolder(
      "movies",
      nodePath.join(tmpdir(), "cevarr-test-library"),
    );
    library.updateItemRootFolder(itemId, rootFolder.id);

    const fs = await import("node:fs");
    const sourceDir = nodePath.join(tmpdir(), "cevarr-test-source", "The Matrix (1999)");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(`${sourceDir}/The.Matrix.1999.1080p.mkv`, "movie-content");

    const importBody = new URLSearchParams({
      downloadId: String(downloadId),
      sourcePath: sourceDir,
    });
    const importResult = await app.handle(
      new Request(`http://localhost/movies/${itemId}/import`, {
        method: "POST",
        body: importBody,
      }),
    );
    expect(importResult.status).toBe(303);

    // 6. Movie should now be "available".
    const available = library.findItems({ module: "movies", type: "movie", limit: 10, offset: 0 });
    expect(available.total).toBe(1);
    expect(createWanted({ db, settings }).statuses([available.items[0]?.id ?? 0])).toEqual(
      new Map([[available.items[0]?.id ?? 0, "available"]]),
    );
    expect(available.items[0]?.mediaFileId).not.toBeNull();
  });

  test("manual import pre-fills source path from the download's save path", async () => {
    const { settings, app, db, library } = bootMovies();

    // Add a movie with a root folder.
    const rootFolder = library.addRootFolder(
      "movies",
      nodePath.join(tmpdir(), "cevarr-test-library"),
    );
    const item = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "The Matrix",
      year: 1999,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "278",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.updateItemRootFolder(item.id, rootFolder.id);

    // A completed download whose files live at a known remote path.
    const downloads = createDownloadRepository(db);
    downloads.createDownloadClient({
      name: "qBittorrent",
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
      releaseTitle: "The Matrix (1999)",
      clientId: "hash-matrix",
      category: "movies",
      status: "completed",
      size: 0,
      savePath: "/downloads/movies/The Matrix (1999)",
    });

    // Source file on disk.
    const fs = await import("node:fs");
    const sourceDir = nodePath.join(tmpdir(), "cevarr-test-source-manual", "The Matrix (1999)");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(`${sourceDir}/The.Matrix.1999.1080p.mkv`, "movie-content");

    const importPage = await app.handle(new Request(`http://localhost/movies/${item.id}/import`));
    const importHtml = await importPage.text();
    expect(importPage.status).toBe(200);
    expect(importHtml).toContain('value="/downloads/movies/The Matrix (1999)"');

    const importBody = new URLSearchParams({
      downloadId: String(download.id),
      sourcePath: sourceDir,
    });
    const importResult = await app.handle(
      new Request(`http://localhost/movies/${item.id}/import`, {
        method: "POST",
        body: importBody,
      }),
    );
    expect(importResult.status).toBe(303);

    const available = library.findItems({ module: "movies", type: "movie", limit: 10, offset: 0 });
    expect(available.total).toBe(1);
    expect(createWanted({ db, settings }).statuses([available.items[0]?.id ?? 0])).toEqual(
      new Map([[available.items[0]?.id ?? 0, "available"]]),
    );
    expect(available.items[0]?.mediaFileId).not.toBeNull();
  });

  test("library filters and pagination", async () => {
    const { app, library } = bootMovies();
    const rootFolder = library.addRootFolder("movies", "/fake/library/movies");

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
        rootFolderId: rootFolder.id,
        folderPath: "",
      });
    }

    const missing = await getHtml(app, "/movies?filter=missing");
    const missingHtml = await missing.text();
    expect(missingHtml).toContain("Movie 1");
    expect(missingHtml).toContain("Movie 3");
    expect(missingHtml).toContain("Movie 5");
    expect(missingHtml).not.toContain("Movie 2");

    const wanted = await getHtml(app, "/movies?filter=wanted");
    const wantedHtml = await wanted.text();
    expect(wantedHtml).toContain("Movie 2");
    expect(wantedHtml).not.toContain("Movie 1");

    const second = await getHtml(app, "/movies?offset=2");
    const secondHtml = await second.text();
    expect(secondHtml).toContain("Movie 3");
  });

  test("detail, edit, delete flow", async () => {
    const { app, library } = bootMovies();
    const rootFolder = library.addRootFolder("movies", "/fake/library/movies");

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
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 136,
      releaseDate: "1999-03-31",
      studio: "Warner Bros.",
      certification: "R",
    });

    // Detail
    const detail = await getHtml(app, `/movies/${item.id}`);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("The Matrix");
    expect(detailHtml).toContain("1999");
    expect(detailHtml).toContain("Warner Bros.");
    expect(detailHtml).toContain("Refresh metadata");
    expect(detailHtml).toContain("button--danger-ghost");

    // Edit
    const edit = await getHtml(app, `/movies/${item.id}/edit`);
    const editHtml = await edit.text();
    expect(editHtml).toContain("Edit movie");
    expect(editHtml).toContain("The Matrix");

    // Update
    const updated = await postForm(app, `/movies/${item.id}/edit`, {
      monitor: "false",
      rootFolderId: "",
      qualityProfileId: "",
    });
    expect(updated.status).toBe(303);
    expect(library.findItemById(item.id)?.monitor).toBe(false);

    // Delete
    const deletePage = await getHtml(app, `/movies/${item.id}/delete`);
    const deleteHtml = await deletePage.text();
    expect(deleteHtml).toContain('class="button button--danger">Delete movie');

    const deleted = await postForm(app, `/movies/${item.id}/delete`, { deleteFiles: "off" });
    expect(deleted.status).toBe(303);
    expect(library.findItemById(item.id)).toBeNull();
  });
});
