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
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { ALL_MODULES } from "../../src/modules";
import { pendingSnapshots } from "../../src/core/undo";
import { readFlash } from "../../src/ui/flash";
import { isOvertaken } from "../../src/ui/routes/undo-overtaken";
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

const FAKE_TMDB_SERIES = {
  id: "1399",
  name: "Game of Thrones",
  firstAirDate: "2011-04-17",
  overview: "Seven noble families fight for control.",
  posterPath: "/poster.jpg",
  seasons: [
    {
      seasonNumber: 1,
      title: "Winter is Coming",
      overview: "The first season",
      posterPath: "/s1.jpg",
    },
    {
      seasonNumber: 2,
      title: "The Kingsroad",
      overview: "The second season",
      posterPath: "/s2.jpg",
    },
  ],
};

const FAKE_RELEASE = {
  title: "Game.of.Thrones.S01E01.1080p.BluRay.x264",
  size: 1_500_000_000,
  seeders: 42,
  leechers: 3,
  infohash: null,
  guid: null,
  indexer: "Fake Indexer",
  category: null,
  publishDate: "2011-04-17",
  link: "magnet:?xt=urn:btih:fakegothash",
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
  const urlString = _input instanceof Request ? _input.url : String(_input);
  if (urlString.includes("/search/tv")) {
    const body = JSON.stringify({
      results: [
        {
          id: FAKE_TMDB_SERIES.id,
          name: FAKE_TMDB_SERIES.name,
          first_air_date: FAKE_TMDB_SERIES.firstAirDate,
          overview: FAKE_TMDB_SERIES.overview,
          poster_path: FAKE_TMDB_SERIES.posterPath,
        },
      ],
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }
  const seasonNumber = /\/tv\/\d+\/season\/(?<number>\d+)/u.exec(urlString)?.groups?.number;
  if (seasonNumber !== undefined) {
    const episodes = [{ episode_number: 1, name: "Winter Is Coming", air_date: "2011-04-17" }];
    return Response.json({
      season_number: Number(seasonNumber),
      episodes: seasonNumber === "1" ? episodes : [],
    });
  }
  if (urlString.includes("/tv/")) {
    const detail = JSON.stringify({
      id: FAKE_TMDB_SERIES.id,
      name: FAKE_TMDB_SERIES.name,
      first_air_date: FAKE_TMDB_SERIES.firstAirDate,
      overview: FAKE_TMDB_SERIES.overview,
      poster_path: FAKE_TMDB_SERIES.posterPath,
      seasons: FAKE_TMDB_SERIES.seasons.map((season) => ({
        season_number: season.seasonNumber,
        name: season.title,
        overview: season.overview,
        poster_path: season.posterPath,
      })),
    });
    return new Response(detail, { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("not found", { status: 404 });
}) as unknown as typeof globalThis.fetch;

function bootTv(): {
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
  const database = createTestDatabase("cevarr-tv-loop-");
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
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv"] });
  const config = testConfig(database.directory, ["tv"]);

  runMigrations(database.db, loadCoreMigrations());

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
    mediaScope: "tv",
    rateLimitMs: 0,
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

describe("tv full loop", () => {
  test("add series → monitor season → search → grab → import → available", async () => {
    const { app, db, library, logger, settings, releases, downloads, downloadsService } = bootTv();

    // 1. Add series: search results → configure → add.
    const addPage = await getHtml(app, "/tv/add?query=Thrones");
    const addHtml = await addPage.text();
    expect(addHtml).toContain("Game of Thrones");

    const configured = await postForm(app, "/tv/add/1399/configure", {
      title: "Game of Thrones",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
      "season-1-monitored": "on",
      "season-2-monitored": "on",
    });
    expect(configured.status).toBe(303);
    const added = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 });
    expect(added.total).toBe(1);
    const [addedItem] = added.items;
    expect(addedItem).toBeDefined();
    if (addedItem === undefined) {
      throw new Error("expected added series item");
    }
    const tvAddFlash = JSON.parse(
      decodeURIComponent(configured.headers.get("set-cookie")?.split(";")[0]?.replace("cevarr_flash=", "") ?? ""),
    ) as { type: string; message: string; action?: { href: string; label: string } };
    expect(tvAddFlash.type).toBe("info");
    expect(tvAddFlash.message).toContain(
      'Added "Game of Thrones". It is monitored. Open the series and use Search and grab, or Manual search to pick a release.',
    );
    expect(tvAddFlash.action).toEqual({
      href: `/tv/${addedItem.id}`,
      label: "Open series",
    });
    expect(tvAddFlash.message).not.toContain("grabbed");
    expect(addedItem).toBeDefined();
    if (addedItem === undefined) {
      throw new Error("expected added series item");
    }
    const itemId = addedItem.id;
    expect(createWanted({ db, settings }).statuses([itemId]).get(itemId)).toBe("wanted");
    expect(addedItem.monitor).toBe(true);

    // 2. Seasons/episodes were created from TMDB.
    const seasons = library.findSeasonsBySeries(itemId);
    expect(seasons.length).toBeGreaterThan(0);

    // 3. Manual search → page loads with query pre-filled.
    const search = await getHtml(app, `/tv/${itemId}/search?query=Thrones`);
    const searchHtml = await search.text();
    expect(searchHtml).toMatch(/<h2 class="card__title visually-hidden">\s*Game of Thrones\s*<\/h2>/u);
    expect(searchHtml).toContain('value="Thrones"');

    // 4. Grab the release through the service-level grab.
    const { createTvService } = await import("../../src/modules/tv/service");
    const service = createTvService({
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

    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await service.grabSeries({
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

    // 5. Complete the download: mark it completed.
    createDownloadRepository(db).updateDownload(downloadId, { status: "completed" });

    // 6. Import: need a root folder and a source file on disk.
    const rootFolder = library.addRootFolder("tv", nodePath.join(tmpdir(), "cevarr-test-library-tv"));
    library.updateItemRootFolder(itemId, rootFolder.id);

    const fs = await import("node:fs");
    const sourceDir = nodePath.join(tmpdir(), "cevarr-test-source-tv", "Game of Thrones", "Season 01");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(`${sourceDir}/Game.of.Thrones.S01E01.1080p.mkv`, "episode-content");

    const importBody = new URLSearchParams({
      downloadId: String(downloadId),
      sourcePath: sourceDir,
    });
    const importResult = await app.handle(
      new Request(`http://localhost/tv/${itemId}/import`, {
        method: "POST",
        body: importBody,
      }),
    );
    expect(importResult.status).toBe(303);

    // 7. Series should now be "available".
    const available = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 });
    expect(available.total).toBe(1);
    expect(createWanted({ db, settings }).statuses([available.items[0]?.id ?? 0])).toEqual(
      new Map([[available.items[0]?.id ?? 0, "available"]]),
    );
    expect(available.items[0]?.mediaFileId).not.toBeNull();
  });

  test("monitored add flashes info that no auto-search ran (no plain success)", async () => {
    const { app, library } = bootTv();

    const configurePage = await getHtml(app, "/tv/add/1399/configure");
    const configureHtml = await configurePage.text();
    expect(configureHtml).toContain("Configure series");

    const added = await postForm(app, "/tv/add/1399/configure", {
      title: "Game of Thrones",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
    });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe(`/tv/1`);

    const items = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 });
    const [item] = items.items;
    expect(item).toBeDefined();
    if (item === undefined) {
      throw new Error("expected tv item");
    }
    expect(item.monitor).toBe(true);

    const encoded = added.headers.get("set-cookie")?.split(";")[0]?.replace("cevarr_flash=", "") ?? "";
    const flash = JSON.parse(decodeURIComponent(encoded)) as {
      type: string;
      message: string;
      action?: { href: string; label: string };
    };
    expect(flash.type).toBe("info");
    expect(flash.message).toContain('Added "Game of Thrones". It is monitored');
    expect(flash.message).toContain("use Search and grab");
    expect(flash.action).toEqual({
      href: `/tv/${item.id}`,
      label: "Open series",
    });
    expect(flash.message).not.toContain("grabbed");
    expect(flash.message).not.toContain("success");
  });

  test("seasons left unchecked when adding are stored as not monitored", async () => {
    const { app, db, library, settings } = bootTv();

    const added = await postForm(app, "/tv/add/1399/configure", {
      title: "Game of Thrones",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
      "season-2-monitored": "on",
    });
    expect(added.status).toBe(303);

    const [item] = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    const itemId = item?.id ?? 0;
    expect(library.findSeasonsBySeries(itemId).map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual(
      [
        [1, false],
        [2, true],
      ],
    );
    // The only aired episode is in season 1, which starts unmonitored along with its episodes.
    const [first] = library.findSeasonsBySeries(itemId);
    expect(
      library
        .findEpisodesBySeries(itemId)
        .filter((episode) => episode.seasonId === first?.id)
        .map((episode) => episode.monitored),
    ).toEqual([false]);
    const wanted = (): string | undefined => createWanted({ db, settings }).statuses([itemId]).get(itemId);
    expect(wanted()).not.toBe("wanted");

    // Monitoring the season switches its episodes on so they are searched.
    const toggled = await postForm(app, `/tv/${String(itemId)}/seasons/${String(first?.id)}/monitor`, {});
    expect(toggled.status).toBe(303);
    expect(wanted()).toBe("wanted");
  });

  test("season switch sets all episodes and undo restores exact prior per-episode state", async () => {
    const { app, db, library, settings } = bootTv();
    const added = await postForm(app, "/tv/add/1399/configure", {
      title: "Game of Thrones",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
      "season-1-monitored": "on",
      "season-2-monitored": "on",
    });
    expect(added.status).toBe(303);
    const [item] = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected series");
    }
    const [first] = library.findSeasonsBySeries(item.id);
    if (first === undefined) {
      throw new Error("expected season");
    }
    const { id: itemId } = item;
    const { id: seasonId } = first;
    db.run(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 2, 'The Kingsroad', '2011-04-24', 1)",
      [itemId, seasonId],
    );
    const episodes = (): { id: number; monitored: boolean }[] =>
      library
        .findEpisodesBySeries(itemId)
        .filter((ep) => ep.seasonId === seasonId)
        .map(({ id, monitored }) => ({ id, monitored }));
    const [ep1, ep2] = episodes();
    if (ep1 === undefined || ep2 === undefined) {
      throw new Error("expected two episodes");
    }
    await postForm(app, `/tv/${String(itemId)}/seasons/${String(seasonId)}/unmonitor`, {});
    expect(episodes().map((ep) => ep.monitored)).toEqual([false, false]);

    // Episode 2 can be toggled on inside the off season and becomes wanted on its own.
    await postForm(app, `/tv/${String(itemId)}/episodes/${String(ep2.id)}/monitor`, {});
    expect(episodes().map((ep) => ep.monitored)).toEqual([false, true]);
    expect(createWanted({ db, settings }).missing("tv")).toEqual([{ itemId, episodeId: ep2.id, versionId: null }]);

    // Turning the season on turns every episode on; undo restores exact prior state (season off, ep1 off, ep2 on).
    const onSeason = await postForm(app, `/tv/${String(itemId)}/seasons/${String(seasonId)}/monitor`, {});
    expect(episodes().map((ep) => ep.monitored)).toEqual([true, true]);
    const snapshot = pendingSnapshots().findLast(
      (entry) => entry.kind === "monitor" && entry.seasons?.has(seasonId) === true,
    );
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) {
      throw new Error("expected monitor snapshot");
    }
    expect(isOvertaken(db)(snapshot)).toBe(false);
    const undoHref = readFlash(onSeason.headers.get("set-cookie"))?.action?.href ?? "";
    expect(undoHref).toMatch(/^\/undo\//u);

    const undone = await postForm(app, undoHref, {});
    expect(undone.status).toBe(303);
    expect(isOvertaken(db)(snapshot)).toBe(true);
    expect(library.findSeasonsBySeries(itemId).find((s) => s.id === seasonId)?.monitored).toBe(false);
    expect(episodes().map(({ id, monitored }) => [id, monitored])).toEqual([
      [ep1.id, false],
      [ep2.id, true],
    ]);
  });

  test("new episodes added later to an off season start unmonitored", async () => {
    const { app, library } = bootTv();
    const added = await postForm(app, "/tv/add/1399/configure", {
      title: "Game of Thrones",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
      "season-2-monitored": "on",
    });
    expect(added.status).toBe(303);
    const [item] = library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    const itemId = item?.id ?? 0;
    const [first] = library.findSeasonsBySeries(itemId);
    const seasonId = first?.id ?? 0;

    library.upsertSeries(itemId, {
      itemId,
      network: "HBO",
      firstAirDate: "2011-04-17",
      status: "Returning Series",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 3,
              absoluteNumber: 3,
              title: "Lord Snow",
              airDate: "2011-05-01",
              overview: "",
              stillPath: "",
              monitored: true,
            },
          ],
        },
      ],
    });
    expect(
      library
        .findEpisodesBySeries(itemId)
        .filter((ep) => ep.seasonId === seasonId)
        .map((ep) => ep.monitored),
    ).toEqual([false, false]);
  });

  test("a rejected add keeps the seasons as they were checked", async () => {
    const { app, library } = bootTv();

    const rejected = await postForm(app, "/tv/add/1399/configure", {
      title: " ",
      monitor: "true",
      rootFolderId: "",
      qualityProfileId: "",
      "season-2-monitored": "on",
    });
    const html = await rejected.text();

    expect(html).toContain("Title is required.");
    expect(/<input[^>]*name="season-1-monitored"[^>]*>/u.exec(html)?.[0]).not.toContain("checked");
    expect(/<input[^>]*name="season-2-monitored"[^>]*>/u.exec(html)?.[0]).toContain("checked");
    expect(library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).total).toBe(0);
  });

  test("monitor toggles on seasons and episodes", async () => {
    const { library } = bootTv();
    const rootFolder = library.addRootFolder("tv", "/fake/library/tv");

    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertSeries(item.id, {
      itemId: item.id,
      network: "HBO",
      firstAirDate: "2011-04-17",
      status: "Returning Series",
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
              title: "Winter is Coming",
              airDate: "2011-04-17",
              overview: "",
              stillPath: "",
              monitored: true,
            },
          ],
        },
      ],
    });

    const seasons = library.findSeasonsBySeries(item.id);
    expect(seasons.length).toBe(1);
    const [season] = seasons;
    expect(season).toBeDefined();
    if (season === undefined) {
      throw new Error("expected season");
    }

    const episodes = library.findEpisodesBySeries(item.id);
    expect(episodes.length).toBe(1);

    // Unmonitor the season.
    library.updateSeasonMonitor(season.id, false);
    const unmonitoredSeasons = library.findSeasonsBySeries(item.id);
    expect(unmonitoredSeasons[0]?.monitored).toBe(false);

    // Unmonitor the episode.
    const [episode] = episodes;
    expect(episode).toBeDefined();
    if (episode === undefined) {
      throw new Error("expected episode");
    }
    library.updateEpisodeMonitor(episode.id, false);
    const unmonitoredEpisodes = library.findEpisodesBySeries(item.id);
    expect(unmonitoredEpisodes[0]?.monitored).toBe(false);
  });

  test("list, detail, edit, delete flow", async () => {
    const { app, library } = bootTv();
    const rootFolder = library.addRootFolder("tv", "/fake/library/tv");

    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Thrones, Game of",
      year: 2011,
      overview: "Seven noble families fight for control.",
      posterPath: "/poster.jpg",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertSeries(item.id, {
      itemId: item.id,
      network: "HBO",
      firstAirDate: "2011-04-17",
      status: "Returning Series",
      seasons: [],
    });

    // List
    const list = await getHtml(app, "/tv");
    const listHtml = await list.text();
    expect(listHtml).toContain("Game of Thrones");

    // Detail
    const detail = await getHtml(app, `/tv/${item.id}`);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("Game of Thrones");
    expect(detailHtml).toContain("2011");
    expect(detailHtml).toContain("HBO");
    expect(detailHtml).toContain("Refresh metadata");
    expect(detailHtml).toContain("button--danger-ghost");

    // Edit
    const edit = await getHtml(app, `/tv/${item.id}/edit`);
    const editHtml = await edit.text();
    expect(editHtml).toContain("Edit series");
    expect(editHtml).toContain("Game of Thrones");

    // Update
    const updated = await postForm(app, `/tv/${item.id}/edit`, {
      monitor: "false",
      rootFolderId: "",
      qualityProfileId: "",
    });
    expect(updated.status).toBe(303);
    expect(library.findItemById(item.id)?.monitor).toBe(false);

    // Delete
    const deletePage = await getHtml(app, `/tv/${item.id}/delete`);
    const deleteHtml = await deletePage.text();
    expect(deleteHtml).toContain('class="button button--danger">Delete series');

    const deleted = await postForm(app, `/tv/${item.id}/delete`, { deleteFiles: "off" });
    expect(deleted.status).toBe(303);
    expect(library.findItemById(item.id)).toBeNull();
  });

  test("library filters and paginates", async () => {
    const { app, db, library } = bootTv();
    const rootFolder = library.addRootFolder("tv", "/fake/library/tv");

    for (let i = 1; i <= 5; i += 1) {
      const { id } = library.upsertItem({
        module: "tv",
        type: "series",
        title: `Show ${i}`,
        sortTitle: `Show ${i}`,
        year: 2000 + i,
        overview: "",
        posterPath: "",
        provider: "tmdb",
        providerId: String(i),
        monitor: true,
        rootFolderId: rootFolder.id,
        folderPath: "",
      });
      if (i % 2 === 0) {
        createMediaFilesRepository(db).createMediaFile({
          itemId: id,
          path: `/fake/library/tv/Show ${i}.mkv`,
          relativePath: `Show ${i}.mkv`,
          size: 1,
          quality: null,
          codec: null,
          hdr: null,
          language: null,
          releaseGroup: null,
          sourceDownloadId: null,
        });
      }
    }

    const missing = await getHtml(app, "/tv?filter=missing");
    const missingHtml = await missing.text();
    expect(missingHtml).toContain("Show 1");
    expect(missingHtml).toContain("Show 3");
    expect(missingHtml).toContain("Show 5");
    expect(missingHtml).not.toContain("Show 2");

    const second = await getHtml(app, "/tv?offset=2");
    const secondHtml = await second.text();
    expect(secondHtml).toContain("Show 3");
  });
});
