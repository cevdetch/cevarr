import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createDownloadRepository,
  createDownloadService,
  createGrabDecision,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import { createEventBus } from "../../src/core/events";
import { createMediaServers } from "../../src/core/media-servers/servers";
import { MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import { removeRows, restoreRows } from "../../src/core/removed-rows";
import { APP_SETTINGS } from "../../src/core/settings";
import {
  keepWatchedEntry,
  listKeptWatched,
  parseWatchedEntryKey,
  readKeptWatchedKeys,
  unkeepWatchedEntry,
  watchedEntryKey,
} from "../../src/core/watched/kept";
import { setWatchedAccountIds, WATCHED_MIN_AGE_KEY, watchedServerKeys } from "../../src/core/watched/settings";
import { ALL_MODULES } from "../../src/modules";
import { readFlash } from "../../src/ui/flash";
import { withRecycleRoutes } from "../../src/ui/routes/recycle-routes";
import { recycledCard } from "../../src/ui/routes/recycled-card";
import { withWatchedRoutes } from "../../src/ui/routes/watched-routes";
import { Elysia } from "elysia";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const API_KEY = "jf-step2-key";
const JF_KEYS = mediaServerKeys("jellyfin");
const JF_WATCHED = watchedServerKeys("jellyfin");
const NOW_MS = Date.parse("2027-06-15T12:00:00.000Z");
const OLD_WATCHED = new Date(NOW_MS - 45 * 86_400_000).toISOString();

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- stop servers before closing databases
    await cleanup();
  }
});

interface FakeJellyfinItem {
  readonly Id: string;
  readonly Type: "Movie" | "Episode";
  readonly Path: string;
  readonly UserData: {
    readonly Played: boolean;
    readonly PlaybackPositionTicks: number;
    readonly LastPlayedDate: string;
  };
}

interface Harness {
  readonly db: Database;
  readonly dir: string;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly deleteDownloadCalls: readonly (readonly number[])[];
  readonly jellyfin: { status: number; items: FakeJellyfinItem[] };
  readonly logs: string[];
  readonly send: (url: string, form?: URLSearchParams | Record<string, string>) => Promise<Response>;
}

function boot(): Harness {
  const jellyfin = { status: 200, items: [] as FakeJellyfinItem[] };
  const jfServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (jellyfin.status !== 200) {
        return new Response("down", { status: jellyfin.status });
      }
      const url = new URL(request.url);
      if (url.pathname === "/Library/VirtualFolders") {
        return Response.json([
          { Name: "Movies", ItemId: "m1", Locations: ["/jf/movies"] },
          { Name: "Shows", ItemId: "t1", Locations: ["/jf/tv"] },
        ]);
      }
      if (url.pathname === "/Users") {
        return Response.json([{ Id: "u-alice", Name: "Alice SecretName" }]);
      }
      if (url.pathname === "/Items") {
        return Response.json({ Items: jellyfin.items, TotalRecordCount: jellyfin.items.length });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(async () => jfServer.stop(true));

  const { db, directory, close } = createTestDatabase("cevarr-watched-step2-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());

  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => {
      logs.push(line);
    },
  });
  const settings = createSettingsService(db, [...APP_SETTINGS, ...MEDIA_SERVER_SETTINGS]);
  settings.set(JF_KEYS.baseUrl, `http://127.0.0.1:${String(jfServer.port)}`);
  settings.set(JF_KEYS.apiKey, API_KEY);
  settings.set(JF_WATCHED.enabled, "true");
  setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
  settings.set(WATCHED_MIN_AGE_KEY, "30");

  const library = createLibraryRepository(db);
  const moviesRoot = path.join(directory, "movies");
  const tvRoot = path.join(directory, "tv");
  mkdirSync(moviesRoot, { recursive: true });
  mkdirSync(tvRoot, { recursive: true });
  library.addRootFolder("movies", moviesRoot);
  library.addRootFolder("tv", tvRoot);

  const bus = createEventBus();
  const indexers = createIndexerRegistry(db, logger, settings);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const seenReleases = createSeenReleases(db);
  const grabDecision = createGrabDecision({
    db,
    library,
    releases,
    downloads,
    indexers,
    seenReleases,
    settings,
    logger,
  });
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    publish: bus.publish,
    logger,
  });
  const rawDownloadsService = createDownloadService({
    grabDecision,
    db,
    downloads,
    library,
    releases,
    indexers,
    settings,
    logger,
    importPipeline,
    publish: bus.publish,
  });
  const deleteDownloadCalls: (readonly number[])[] = [];
  const downloadsService: typeof rawDownloadsService = {
    ...rawDownloadsService,
    async deleteDownloads(ids, deleteFiles) {
      deleteDownloadCalls.push([...ids]);
      const outcomes = await rawDownloadsService.deleteDownloads(ids, deleteFiles);
      return outcomes;
    },
  };

  const activeManifests = ALL_MODULES.filter((manifest) => manifest.id === "movies" || manifest.id === "tv");
  const mediaServers = createMediaServers({
    db,
    settings,
    logger,
    bus,
    modules: ["movies", "tv"],
  });
  cleanups.push(mediaServers.stop);

  const app = new Elysia();
  withRecycleRoutes(app, { db, settings, logger, publish: bus.publish });
  withWatchedRoutes(app, {
    db,
    logger,
    settings,
    modules: activeManifests,
    mediaServers: mediaServers.list,
    search: {
      db,
      logger,
      settings,
      library,
      indexers,
      downloads,
      downloadsService,
      grabDecision,
      seenReleases,
    },
    publish: bus.publish,
    nowMs: () => NOW_MS,
  });

  return {
    db,
    dir: directory,
    settings,
    library,
    downloads,
    deleteDownloadCalls,
    jellyfin,
    logs,
    send: async (url, form) => {
      let body: URLSearchParams | undefined;
      if (form !== undefined) {
        body = form instanceof URLSearchParams ? form : new URLSearchParams(form);
      }
      return app.handle(new Request(`http://localhost${url}`, body === undefined ? {} : { method: "POST", body }));
    },
  };
}

function writeMediaFile(root: string, relPath: string, bytes = 1024): string {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes, 1));
  return full;
}

function flashFrom(response: Response): ReturnType<typeof readFlash> {
  return readFlash(response.headers.getSetCookie().join("; "));
}

function extractHiddenValue(html: string, name: string): string {
  const match = new RegExp(`name="${name}"[^>]*value="(?<val>[^"]*)"`, "u").exec(html);
  return match?.groups?.val ?? "";
}

describe("Keep and undo on /watched", () => {
  test("parses strict target keys and rejects malformed or mismatched targets", () => {
    expect(parseWatchedEntryKey("item:12")).toEqual({ kind: "item", itemId: 12 });
    expect(parseWatchedEntryKey("season:3:9")).toEqual({ kind: "season", itemId: 3, seasonId: 9 });
    expect(parseWatchedEntryKey("item:0")).toBeNull();
    expect(parseWatchedEntryKey("season:1:0")).toBeNull();
    expect(parseWatchedEntryKey("episode:1:2")).toBeNull();
    expect(parseWatchedEntryKey("../etc")).toBeNull();
  });

  test("keeps a movie and one season separately, supports one-click flash Undo and Kept view even when Jellyfin is down", async () => {
    const { db, dir, library, jellyfin, send } = boot();
    const moviePath = writeMediaFile(path.join(dir, "movies"), "Arrival/Arrival.mkv", 4096);
    const movie = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Arrival",
      sortTitle: "Arrival",
      year: 2016,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "329865",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "Arrival"),
    });
    db.prepare("INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?)").run(
      movie.id,
      moviePath,
      "Arrival/Arrival.mkv",
      4096,
      "2026-01-01T00:00:00.000Z",
    );

    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Andor",
      sortTitle: "Andor",
      year: 2022,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "83867",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "Andor"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const ep1 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2022-09-21', 1) RETURNING id",
      )
      .get(show.id, s1.id) as { id: number };
    const ep2 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2025-04-22', 1) RETURNING id",
      )
      .get(show.id, s2.id) as { id: number };
    const s1Path = writeMediaFile(path.join(dir, "tv"), "Andor/Season 1/S01E01.mkv", 2048);
    const s2Path = writeMediaFile(path.join(dir, "tv"), "Andor/Season 2/S02E01.mkv", 3072);
    const mf1 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(show.id, s1Path, "Andor/Season 1/S01E01.mkv", 2048, "2026-01-01T00:00:00.000Z") as { id: number };
    const mf2 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(show.id, s2Path, "Andor/Season 2/S02E01.mkv", 3072, "2026-01-01T00:00:00.000Z") as { id: number };
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf1.id, ep1.id);
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf2.id, ep2.id);

    jellyfin.items = [
      {
        Id: "1",
        Type: "Movie",
        Path: "/jf/movies/Arrival/Arrival.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
      {
        Id: "2",
        Type: "Episode",
        Path: "/jf/tv/Andor/Season 1/S01E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
      {
        Id: "3",
        Type: "Episode",
        Path: "/jf/tv/Andor/Season 2/S02E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
    ];

    // Nothing is ticked at first.
    const initialRes = await send("/watched");
    const initialHtml = await initialRes.text();
    expect(initialHtml).toContain("Arrival");
    expect(initialHtml).toContain("Season 1");
    expect(initialHtml).toContain("Season 2");
    expect(initialHtml).not.toContain("checked");

    // Keeping a series as a whole ("item:<showId>") or a movie with a season is rejected.
    expect(keepWatchedEntry(db, { kind: "item", itemId: show.id }, ["movies", "tv"])).toBeNull();
    expect(keepWatchedEntry(db, { kind: "season", itemId: movie.id, seasonId: s1.id }, ["movies", "tv"])).toBeNull();

    // Keep Season 1 only -> Season 2 and Arrival stay visible; flash carries a one-click POST Undo button.
    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const keepRes = await send("/watched/keep", { key: s1Key });
    expect(keepRes.status).toBe(303);
    const keepFlash = flashFrom(keepRes);
    expect(keepFlash?.message).toContain("Andor — Season 1");
    expect(keepFlash?.action).toEqual({ href: `/watched/unkeep/${s1Key}`, label: "Undo", method: "post" });

    const afterKeepRes = await send("/watched");
    const afterKeepHtml = await afterKeepRes.text();
    expect(afterKeepHtml).toContain("Arrival");
    expect(afterKeepHtml).toContain("Season 2");
    expect(afterKeepHtml).not.toContain(`value="${s1Key}"`);
    expect(afterKeepHtml).toContain("/watched?view=kept");

    // Kept view loads and lets admin undo even while Jellyfin is down; Suggested chip hides unknown count.
    jellyfin.status = 503;
    const unreachableRes = await send("/watched");
    expect(unreachableRes.status).toBe(200);
    const unreachableHtml = await unreachableRes.text();
    expect(unreachableHtml).toContain(">Suggested</a>");
    expect(unreachableHtml).not.toContain('Suggested <span class="chip__count">0</span>');
    expect(unreachableHtml).toContain('Kept <span class="chip__count">1</span>');

    const keptViewRes = await send("/watched?view=kept");
    expect(keptViewRes.status).toBe(200);
    const keptViewHtml = await keptViewRes.text();
    expect(keptViewHtml).toContain("Andor");
    expect(keptViewHtml).toContain("Season 1");

    // One-click Undo endpoint restores Season 1.
    const undoRes = await send(`/watched/unkeep/${s1Key}`, {});
    expect(undoRes.status).toBe(303);
    expect(listKeptWatched(db, ["movies", "tv"])).toEqual([]);

    // Re-keep and verify CASCADE deletes kept row when the season is deleted.
    await send("/watched/keep", { key: s1Key });
    expect(listKeptWatched(db, ["movies", "tv"])).toHaveLength(1);
    db.prepare("DELETE FROM episode_files WHERE episode_id = ?").run(ep1.id);
    db.prepare("DELETE FROM episodes WHERE season_id = ?").run(s1.id);
    db.prepare("DELETE FROM seasons WHERE id = ?").run(s1.id);
    expect(listKeptWatched(db, ["movies", "tv"])).toEqual([]);
  });

  test("preserves kept movie and kept season across removeRows and restoreRows even after SQLite ID reuse", () => {
    const { db, dir, library } = boot();
    const arrival = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Arrival",
      sortTitle: "Arrival",
      year: 2016,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "329865",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "Arrival"),
    });
    const andor = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Andor",
      sortTitle: "Andor",
      year: 2022,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "83867",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "Andor"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(andor.id);
    const andorS1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(andor.id) as { id: number };

    // Duplicate keep calls stay deduplicated by the expression unique index.
    expect(keepWatchedEntry(db, { kind: "item", itemId: arrival.id }, ["movies", "tv"])).not.toBeNull();
    expect(keepWatchedEntry(db, { kind: "item", itemId: arrival.id }, ["movies", "tv"])).not.toBeNull();
    expect(
      keepWatchedEntry(db, { kind: "season", itemId: andor.id, seasonId: andorS1.id }, ["movies", "tv"]),
    ).not.toBeNull();
    expect(
      keepWatchedEntry(db, { kind: "season", itemId: andor.id, seasonId: andorS1.id }, ["movies", "tv"]),
    ).not.toBeNull();
    expect(listKeptWatched(db, ["movies", "tv"])).toHaveLength(2);

    const removedArrival = removeRows(db, "items", arrival.id);
    const removedAndor = removeRows(db, "items", andor.id);
    expect(removedArrival).not.toBeNull();
    expect(removedAndor).not.toBeNull();
    expect(listKeptWatched(db, ["movies", "tv"])).toEqual([]);

    // Reuse Arrival's and Andor's old SQLite IDs with new titles, and keep Dune too.
    const dune = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Dune",
      sortTitle: "Dune",
      year: 2021,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "438631",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "Dune"),
    });
    const severance = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Severance",
      sortTitle: "Severance",
      year: 2022,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "95396",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "Severance"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(severance.id);
    const sevS1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(severance.id) as { id: number };
    expect(dune.id).toBe(arrival.id);
    expect(severance.id).toBe(andor.id);
    expect(sevS1.id).toBe(andorS1.id);
    keepWatchedEntry(db, { kind: "item", itemId: dune.id }, ["movies", "tv"]);

    // Restore both Arrival and Andor: must succeed with remapped IDs without colliding or hiding Severance.
    if (removedArrival === null || removedAndor === null) {
      throw new Error("expected removed rows");
    }
    const restoredArrival = restoreRows(db, removedArrival);
    const restoredAndor = restoreRows(db, removedAndor);
    expect("id" in restoredArrival).toBeTrue();
    expect("id" in restoredAndor).toBeTrue();
    const newArrivalId = "id" in restoredArrival ? restoredArrival.id : -1;
    const newAndorId = "id" in restoredAndor ? restoredAndor.id : -1;
    const [newAndorS1] = library.findSeasonsBySeries(newAndorId);
    expect(newArrivalId).not.toBe(dune.id);
    expect(newAndorS1).toBeDefined();
    expect(newAndorS1?.id).not.toBe(sevS1.id);

    const keys = readKeptWatchedKeys(db);
    expect(keys.has(watchedEntryKey({ kind: "item", itemId: dune.id }))).toBeTrue();
    expect(keys.has(watchedEntryKey({ kind: "item", itemId: newArrivalId }))).toBeTrue();
    expect(keys.has(watchedEntryKey({ kind: "season", itemId: newAndorId, seasonId: newAndorS1?.id ?? 0 }))).toBeTrue();
    expect(keys.has(watchedEntryKey({ kind: "season", itemId: severance.id, seasonId: sevS1.id }))).toBeFalse();

    // Unkeeping restored Arrival removes only Arrival, leaving Dune and Andor S1 kept.
    const unkept = unkeepWatchedEntry(db, watchedEntryKey({ kind: "item", itemId: newArrivalId }));
    expect(unkept?.label).toBe("Arrival");
    expect(
      listKeptWatched(db, ["movies", "tv"])
        .map((entry) => entry.title)
        .toSorted(),
    ).toEqual(["Andor", "Dune"]);
  });
});

describe("Bulk Delete files from /watched", () => {
  test("deletes a mixed selection of a movie and two seasons of the same series, recycles together with Put back all, and preserves other seasons", async () => {
    const { db, dir, library, settings, jellyfin, send, logs } = boot();
    const moviePath = writeMediaFile(path.join(dir, "movies"), "Dune/Dune.mkv", 8192);
    const movie = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Dune",
      sortTitle: "Dune",
      year: 2021,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "438631",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "Dune"),
    });
    db.prepare("INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?)").run(
      movie.id,
      moviePath,
      "Dune/Dune.mkv",
      8192,
      "2026-01-01T00:00:00.000Z",
    );

    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Severance",
      sortTitle: "Severance",
      year: 2022,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "95396",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "Severance"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s3 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 3, 'Season 3', 1) RETURNING id",
      )
      .get(show.id) as { id: number };

    const addEp = (seasonId: number, rel: string, bytes: number): string => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, bytes);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, bytes, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
      return full;
    };

    const s1Path = addEp(s1.id, "Severance/Season 1/S01E01.mkv", 2048);
    const s2Path = addEp(s2.id, "Severance/Season 2/S02E01.mkv", 3072);
    const s3Path = addEp(s3.id, "Severance/Season 3/S03E01.mkv", 4096);

    jellyfin.items = [
      {
        Id: "1",
        Type: "Movie",
        Path: "/jf/movies/Dune/Dune.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
      {
        Id: "2",
        Type: "Episode",
        Path: "/jf/tv/Severance/Season 1/S01E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
      {
        Id: "3",
        Type: "Episode",
        Path: "/jf/tv/Severance/Season 2/S02E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: OLD_WATCHED },
      },
    ];

    // Step 1: Preview deleting Dune + Season 1 + Season 2 together.
    const movieKey = watchedEntryKey({ kind: "item", itemId: movie.id });
    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const previewForm = new URLSearchParams();
    previewForm.append("entries", movieKey);
    previewForm.append("entries", s1Key);
    previewForm.append("entries", s2Key);
    const previewRes = await send("/watched/delete-files", previewForm);
    expect(previewRes.status).toBe(200);
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain("Dune (2021)");
    expect(previewHtml).toContain("Severance (2022) — Season 1");
    expect(previewHtml).toContain("Severance (2022) — Season 2");
    expect(previewHtml).not.toContain("Alice");
    // Preview never deletes files.
    expect(existsSync(moviePath)).toBeTrue();
    expect(existsSync(s1Path)).toBeTrue();
    expect(existsSync(s2Path)).toBeTrue();

    // Step 2: Confirm deletion ("Do not get them again").
    const snapshot = extractHiddenValue(previewHtml, "snapshot");
    expect(snapshot).not.toBe("");
    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", movieKey);
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "stop");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);

    const flash = flashFrom(confirmRes);
    expect(flash?.type).toBe("success");
    expect(flash?.message).toContain("Deleted 3 files of 3 selections.");
    expect(flash?.action?.label).toBe("Put back all");
    expect(flash?.action?.href).toStartWith("/recycled/group/");

    // Dune, Season 1, and Season 2 files moved to recycle; Season 3 untouched and still monitored.
    expect(existsSync(moviePath)).toBeFalse();
    expect(existsSync(s1Path)).toBeFalse();
    expect(existsSync(s2Path)).toBeFalse();
    expect(existsSync(s3Path)).toBeTrue();
    expect(library.findItemById(movie.id)?.monitor).toBeFalse();
    const seasonsAfter = library.findSeasonsBySeries(show.id);
    expect(seasonsAfter.find((s) => s.id === s1.id)?.monitored).toBeFalse();
    expect(seasonsAfter.find((s) => s.id === s2.id)?.monitored).toBeFalse();
    expect(seasonsAfter.find((s) => s.id === s3.id)?.monitored).toBeTrue();

    // All three share one recycle batch group, render as mixed "titles" on /recently-deleted, and restore together via POST.
    const recycled = db.query<{ batch_group: string | null }, []>("SELECT batch_group FROM recycled").all();
    expect(recycled).toHaveLength(3);
    const group = recycled[0]?.batch_group ?? "";
    expect(group).toBeTruthy();
    expect(recycled.every((row) => row.batch_group === group)).toBeTrue();

    const cardHtml = recycledCard(db, settings, "UTC");
    expect(cardHtml).toContain(">titles</td>");
    expect(cardHtml).toContain("3 titles:");
    expect(cardHtml).not.toContain("3 series:");
    expect(cardHtml).not.toContain("3 movies:");

    const restoreRes = await send(`/recycled/group/${encodeURIComponent(group)}/restore`, {});
    expect(restoreRes.status).toBe(303);
    expect(restoreRes.headers.get("location")).toBe("/recently-deleted#recycle-folder");
    const restoreFlash = flashFrom(restoreRes);
    expect(restoreFlash?.type).toBe("success");
    expect(restoreFlash?.message).toContain("Put back 3 files of 3 titles.");
    expect(existsSync(moviePath)).toBeTrue();
    expect(existsSync(s1Path)).toBeTrue();
    expect(existsSync(s2Path)).toBeTrue();

    // Privacy check: no user name or title leaked to logs.
    expect(logs.join("\n")).not.toContain("Alice");
    expect(logs.join("\n")).not.toContain("Severance");
  });

  test("rejects stale snapshot with 409 without deleting and returns 404 when watched suggestions are off", async () => {
    const { db, dir, library, settings, send } = boot();
    const moviePath = writeMediaFile(path.join(dir, "movies"), "Stale/Stale.mkv", 2048);
    const movie = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Stale",
      sortTitle: "Stale",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "999001",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "Stale"),
    });
    db.prepare("INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?)").run(
      movie.id,
      moviePath,
      "Stale/Stale.mkv",
      2048,
      "2026-01-01T00:00:00.000Z",
    );

    const key = watchedEntryKey({ kind: "item", itemId: movie.id });
    const previewRes = await send("/watched/delete-files", { entries: key });
    const previewHtml = await previewRes.text();
    const snapshot = extractHiddenValue(previewHtml, "snapshot");

    // Mutate item monitoring after preview -> snapshot becomes stale.
    library.updateItemMonitor(movie.id, false);
    const staleRes = await send("/watched/delete-files/confirm", {
      entries: key,
      snapshot,
      after: "stop",
      intent: "confirm",
    });
    expect(staleRes.status).toBe(409);
    expect(existsSync(moviePath)).toBeTrue();

    // Off means off for all Step 2 routes.
    settings.set(JF_WATCHED.enabled, "false");
    const keepOff = await send("/watched/keep", { key });
    const unkeepOff = await send("/watched/unkeep", { key });
    const unkeepParamOff = await send(`/watched/unkeep/${key}`, {});
    const previewOff = await send("/watched/delete-files", { entries: key });
    const confirmOff = await send("/watched/delete-files/confirm", { entries: key, snapshot, after: "stop" });
    expect([keepOff.status, unkeepOff.status, unkeepParamOff.status, previewOff.status, confirmOff.status]).toEqual([
      404, 404, 404, 404, 404,
    ]);
  });

  test("removes a shared multi-season pack torrent when all seasons using it are deleted together from /watched", async () => {
    const { db, dir, library, downloads, send } = boot();
    const removedHashes: string[] = [];
    const qbtServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/api/v2/auth/login") {
          return new Response("Ok.", { headers: { "set-cookie": "SID=test-sid; path=/" } });
        }
        if (url.pathname === "/api/v2/torrents/delete") {
          const text = await request.text();
          const params = new URLSearchParams(text);
          removedHashes.push(params.get("hashes") ?? "");
          return new Response("Ok.");
        }
        if (url.pathname === "/api/v2/torrents/info") {
          return Response.json([]);
        }
        return new Response("Ok.");
      },
    });
    cleanups.push(async () => qbtServer.stop(true));

    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: `http://127.0.0.1:${String(qbtServer.port)}`,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "tv", category: "tv" }],
      pathMapping: [],
      enabled: true,
    });

    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "TwoSeasonPack",
      sortTitle: "TwoSeasonPack",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "881122",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "TwoSeasonPack"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const dl = downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "aabbccddeeff0011223344556677889900112233",
      category: "tv",
      releaseTitle: "TwoSeasonPack.S01-S02.1080p",
      size: 8192,
      status: "imported",
    });

    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const addPackEp = (seasonId: number, rel: string): string => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 4096);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, source_download_id, imported_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, 4096, dl.id, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
      return full;
    };

    const p1 = addPackEp(s1.id, "TwoSeasonPack/Season 1/S01E01.mkv");
    const p2 = addPackEp(s2.id, "TwoSeasonPack/Season 2/S02E01.mkv");

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const previewForm = new URLSearchParams();
    previewForm.append("entries", s1Key);
    previewForm.append("entries", s2Key);
    const previewRes = await send("/watched/delete-files", previewForm);
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain("TwoSeasonPack.S01-S02.1080p");

    const snapshot = extractHiddenValue(previewHtml, "snapshot");
    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "stop");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);
    expect(existsSync(p1)).toBeFalse();
    expect(existsSync(p2)).toBeFalse();
    expect(removedHashes).toEqual(["aabbccddeeff0011223344556677889900112233"]);
  });

  test("promotes a running multi-season download to cancel and cancels it on confirm while keeping broader S01-S03 packs", async () => {
    const { db, dir, library, downloads, send } = boot();
    const cancelledHashes: string[] = [];
    const qbtServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/api/v2/auth/login") {
          return new Response("Ok.", { headers: { "set-cookie": "SID=test-sid; path=/" } });
        }
        if (url.pathname === "/api/v2/torrents/delete") {
          const params = new URLSearchParams(await request.text());
          cancelledHashes.push(params.get("hashes") ?? "");
          return new Response("Ok.");
        }
        if (url.pathname === "/api/v2/torrents/info") {
          return Response.json([]);
        }
        return new Response("Ok.");
      },
    });
    cleanups.push(async () => qbtServer.stop(true));

    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: `http://127.0.0.1:${String(qbtServer.port)}`,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "tv", category: "tv" }],
      pathMapping: [],
      enabled: true,
    });
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "RunningPack",
      sortTitle: "RunningPack",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "881133",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "RunningPack"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s3 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 3, 'Season 3', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const addEp = (seasonId: number, rel: string): void => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 2048);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, 2048, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
    };
    addEp(s1.id, "RunningPack/Season 1/S01E01.mkv");
    addEp(s2.id, "RunningPack/Season 2/S02E01.mkv");
    addEp(s3.id, "RunningPack/Season 3/S03E01.mkv");
    const dl12 = downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "1122334455667788990011223344556677889900",
      category: "tv",
      releaseTitle: "RunningPack.S01-S02.2160p",
      size: 16_384,
      status: "downloading",
    });
    const dl13 = downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "9988776655443322110099887766554433221100",
      category: "tv",
      releaseTitle: "RunningPack.S01-S03.2160p",
      size: 24_576,
      status: "downloading",
    });

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const form = new URLSearchParams();
    form.append("entries", s1Key);
    form.append("entries", s2Key);
    const previewRes = await send("/watched/delete-files", form);
    const html = await previewRes.text();

    expect(previewRes.status).toBe(200);
    expect(html).toContain("RunningPack.S01-S02.2160p");
    expect(html).toContain("Running download only covers the episodes being removed.");
    expect(html).toContain("RunningPack.S01-S03.2160p");
    expect(html).toContain("Still holds: S03E01");

    const snapshot = extractHiddenValue(html, "snapshot");
    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "stop");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);
    expect(cancelledHashes).toEqual(["1122334455667788990011223344556677889900"]);
    expect(downloads.findDownload(dl12.id)?.status).toBe("deleted");
    expect(downloads.findDownload(dl13.id)?.status).toBe("downloading");
  });

  test("Update preview switches to Get another release and keeps files until replacement is imported", async () => {
    const { db, dir, library, send } = boot();
    const moviePath = writeMediaFile(path.join(dir, "movies"), "ReplaceMe/ReplaceMe.mkv", 4096);
    const movie = library.upsertItem({
      module: "movies",
      type: "movie",
      title: 'Replace & "Swap"',
      sortTitle: "Replace",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "774411",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "movies", "ReplaceMe"),
    });
    db.prepare("INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?)").run(
      movie.id,
      moviePath,
      "ReplaceMe/ReplaceMe.mkv",
      4096,
      "2026-01-01T00:00:00.000Z",
    );

    const key = watchedEntryKey({ kind: "item", itemId: movie.id });
    const updateRes = await send("/watched/delete-files/confirm", {
      entries: key,
      after: "replace",
      intent: "preview",
    });
    expect(updateRes.status).toBe(200);
    const updateHtml = await updateRes.text();
    expect(updateHtml).toContain("Replace &amp; &quot;Swap&quot; (2024)");
    expect(updateHtml).toContain("Get another release");
    expect(updateHtml).toContain("Kept for now");

    const snapshot = extractHiddenValue(updateHtml, "snapshot");
    const confirmRes = await send("/watched/delete-files/confirm", {
      entries: key,
      snapshot,
      after: "replace",
      intent: "confirm",
    });
    expect(confirmRes.status).toBe(303);
    // File stays on disk when deleteNow is not ticked.
    expect(existsSync(moviePath)).toBeTrue();
    const flash = flashFrom(confirmRes);
    expect(flash?.message).toContain("started looking for another release");
  });

  test("replaces two seasons of an unmonitored series and unmonitored version without failing on the second season", async () => {
    const { db, dir, library, send } = boot();
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "UnmonShow",
      sortTitle: "UnmonShow",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "775500",
      monitor: false,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "UnmonShow"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const version4k = db
      .prepare("INSERT INTO item_versions (item_id, name, monitor, created_at) VALUES (?, '4K', 0, ?) RETURNING id")
      .get(show.id, "2026-01-01T00:00:00.000Z") as { id: number };
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const addVersionEp = (seasonId: number, rel: string): number => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 4096);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, version_id, imported_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, 4096, version4k.id, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
      return ep.id;
    };
    const ep1 = addVersionEp(s1.id, "UnmonShow/Season 1/S01E01.2160p.mkv");
    const ep2 = addVersionEp(s2.id, "UnmonShow/Season 2/S02E01.2160p.mkv");

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const previewForm = new URLSearchParams();
    previewForm.append("entries", s1Key);
    previewForm.append("entries", s2Key);
    previewForm.set("after", "replace");
    previewForm.set("intent", "preview");
    const previewRes = await send("/watched/delete-files/confirm", previewForm);
    expect(previewRes.status).toBe(200);
    const snapshot = extractHiddenValue(await previewRes.text(), "snapshot");

    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "replace");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);
    const flash = flashFrom(confirmRes);
    expect(flash?.message).toContain(
      "Blocked the current releases and started looking for other releases for 2 selections.",
    );
    expect(flash?.message).not.toContain("left as it was");
    expect(flash?.message).not.toContain("changed");
    expect(library.findItemById(show.id)?.monitor).toBeTrue();
    const versionMonitor = db
      .query<{ monitor: number }, [number]>("SELECT monitor FROM item_versions WHERE id = ?")
      .get(version4k.id)?.monitor;
    expect(versionMonitor).toBe(1);

    const openRequests = db
      .query<{ episode_id: number | null }, [number]>(
        "SELECT episode_id FROM replacement_requests WHERE item_id = ? ORDER BY episode_id ASC",
      )
      .all(show.id);
    expect(openRequests.map((req) => req.episode_id)).toEqual([ep1, ep2]);
  });

  test("deletes two seasons of an unmonitored series and unmonitored version with default Do not get them again", async () => {
    const { db, dir, library, send } = boot();
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "EndedUnmonShow",
      sortTitle: "EndedUnmonShow",
      year: 2021,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "775599",
      monitor: false,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "EndedUnmonShow"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const version4k = db
      .prepare("INSERT INTO item_versions (item_id, name, monitor, created_at) VALUES (?, '4K', 0, ?) RETURNING id")
      .get(show.id, "2026-01-01T00:00:00.000Z") as { id: number };
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const addVersionEp = (seasonId: number, rel: string): string => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 4096);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, version_id, imported_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, 4096, version4k.id, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
      return full;
    };
    const p1 = addVersionEp(s1.id, "EndedUnmonShow/Season 1/S01E01.2160p.mkv");
    const p2 = addVersionEp(s2.id, "EndedUnmonShow/Season 2/S02E01.2160p.mkv");

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const previewForm = new URLSearchParams();
    previewForm.append("entries", s1Key);
    previewForm.append("entries", s2Key);
    const previewRes = await send("/watched/delete-files", previewForm);
    expect(previewRes.status).toBe(200);
    const snapshot = extractHiddenValue(await previewRes.text(), "snapshot");

    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "stop");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);

    const flash = flashFrom(confirmRes);
    expect(flash?.type).toBe("success");
    expect(flash?.message).toContain("Deleted 2 files of 2 selections.");
    expect(flash?.message).not.toContain("left as it was");
    expect(existsSync(p1)).toBeFalse();
    expect(existsSync(p2)).toBeFalse();
    expect(library.findItemById(show.id)?.monitor).toBeFalse();
    const versionMonitor = db
      .query<{ monitor: number }, [number]>("SELECT monitor FROM item_versions WHERE id = ?")
      .get(version4k.id)?.monitor;
    expect(versionMonitor).toBe(0);
  });

  test("does not retry cancelling an already-attempted single-season download on a disabled client and counts unique titles when search budget is exhausted", async () => {
    const { db, dir, library, downloads, deleteDownloadCalls, send } = boot();
    const client = downloads.createDownloadClient({
      name: "DisabledQbt",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:1",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "tv", category: "tv" }],
      pathMapping: [],
      enabled: false,
    });
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "FlakyShow",
      sortTitle: "FlakyShow",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "778811",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "FlakyShow"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const addEp = (seasonId: number, rel: string): void => {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(show.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 2048);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
        )
        .get(show.id, full, rel, 2048, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
    };
    addEp(s1.id, "FlakyShow/Season 1/S01E01.mkv");
    addEp(s2.id, "FlakyShow/Season 2/S02E01.mkv");
    const dlS1 = downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
      category: "tv",
      releaseTitle: "FlakyShow.S01.2160p",
      size: 8192,
      status: "downloading",
    });

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const s2Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s2.id });
    const previewForm = new URLSearchParams();
    previewForm.append("entries", s1Key);
    previewForm.append("entries", s2Key);
    const previewRes = await send("/watched/delete-files", previewForm);
    const snapshot = extractHiddenValue(await previewRes.text(), "snapshot");

    const confirmForm = new URLSearchParams();
    confirmForm.append("entries", s1Key);
    confirmForm.append("entries", s2Key);
    confirmForm.set("snapshot", snapshot);
    confirmForm.set("after", "stop");
    confirmForm.set("intent", "confirm");
    const confirmRes = await send("/watched/delete-files/confirm", confirmForm);
    expect(confirmRes.status).toBe(303);
    // Single-season download must only be attempted once (never retried by cancelPromotedInFlight).
    expect(deleteDownloadCalls.filter((ids) => ids.includes(dlS1.id))).toEqual([[dlS1.id]]);
    expect(downloads.findDownload(dlS1.id)?.status).toBe("downloading");
    expect(flashFrom(confirmRes)?.message).toContain("Left in client: FlakyShow.S01.2160p");

    // Exhaust today's TV search budget (50 items) and replace two seasons of one show -> reports 1 waiting title, not 2.
    const nowIso = new Date().toISOString();
    const insertOutcome = db.prepare(
      "INSERT INTO daily_search_usage (module, item_id, grabs, searched_at) VALUES ('tv', ?, 0, ?)",
    );
    for (let idx = 1; idx <= 50; idx += 1) {
      insertOutcome.run(10_000 + idx, nowIso);
    }
    const budgetShow = library.upsertItem({
      module: "tv",
      type: "series",
      title: "BudgetShow",
      sortTitle: "BudgetShow",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "778822",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "BudgetShow"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(budgetShow.id);
    const bs1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(budgetShow.id) as { id: number };
    const bs2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(budgetShow.id) as { id: number };
    for (const [seasonId, rel] of [
      [bs1.id, "BudgetShow/Season 1/S01E01.mkv"],
      [bs2.id, "BudgetShow/Season 2/S02E01.mkv"],
    ] as const) {
      const ep = db
        .prepare(
          "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
        )
        .get(budgetShow.id, seasonId) as { id: number };
      const full = writeMediaFile(path.join(dir, "tv"), rel, 2048);
      const mf = db
        .prepare(
          "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
        )
        .get(budgetShow.id, full, rel, 2048, "2026-01-01T00:00:00.000Z") as { id: number };
      db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf.id, ep.id);
    }
    const bs1Key = watchedEntryKey({ kind: "season", itemId: budgetShow.id, seasonId: bs1.id });
    const bs2Key = watchedEntryKey({ kind: "season", itemId: budgetShow.id, seasonId: bs2.id });
    const budgetPreview = new URLSearchParams();
    budgetPreview.append("entries", bs1Key);
    budgetPreview.append("entries", bs2Key);
    budgetPreview.set("after", "replace");
    budgetPreview.set("intent", "preview");
    const budgetPreviewRes = await send("/watched/delete-files/confirm", budgetPreview);
    const budgetSnap = extractHiddenValue(await budgetPreviewRes.text(), "snapshot");

    const budgetConfirm = new URLSearchParams();
    budgetConfirm.append("entries", bs1Key);
    budgetConfirm.append("entries", bs2Key);
    budgetConfirm.set("snapshot", budgetSnap);
    budgetConfirm.set("after", "replace");
    budgetConfirm.set("intent", "confirm");
    const budgetConfirmRes = await send("/watched/delete-files/confirm", budgetConfirm);
    expect(budgetConfirmRes.status).toBe(303);
    const budgetFlash = flashFrom(budgetConfirmRes);
    expect(budgetFlash?.message).toContain("1 waits for the regular searches.");
    expect(budgetFlash?.message).not.toContain("2 wait for the regular searches.");
  });

  test("keeps Season 1-3 and S01.to.S03 running packs when deleting Season 1 and sorts kept episodes by season then episode", async () => {
    const { db, dir, library, downloads, send } = boot();
    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:1",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "tv", category: "tv" }],
      pathMapping: [],
      enabled: false,
    });
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "SpanNames",
      sortTitle: "SpanNames",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "779900",
      monitor: true,
      rootFolderId: null,
      folderPath: path.join(dir, "tv", "SpanNames"),
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s2 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 2, 'Season 2', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const s3 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 3, 'Season 3', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const ep1 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-01-01', 1) RETURNING id",
      )
      .get(show.id, s1.id) as { id: number };
    // Season 2 has E2 & E3 while Season 3 has E1 so sorting by episode alone would wrongly put S03E01 first.
    db.prepare(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 2, 'E2', '2024-02-01', 1)",
    ).run(show.id, s2.id);
    db.prepare(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 3, 'E3', '2024-02-08', 1)",
    ).run(show.id, s2.id);
    db.prepare(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2024-03-01', 1)",
    ).run(show.id, s3.id);

    const s1Path = writeMediaFile(path.join(dir, "tv"), "SpanNames/Season 1/S01E01.mkv", 2048);
    const mf1 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(show.id, s1Path, "SpanNames/Season 1/S01E01.mkv", 2048, "2026-01-01T00:00:00.000Z") as { id: number };
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf1.id, ep1.id);

    downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "1111111111111111111111111111111111111111",
      category: "tv",
      releaseTitle: "SpanNames.Season 1-3.2160p",
      size: 20_000,
      status: "downloading",
    });
    downloads.createDownload({
      itemId: show.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "2222222222222222222222222222222222222222",
      category: "tv",
      releaseTitle: "SpanNames.S01.to.S03.2160p",
      size: 20_000,
      status: "downloading",
    });

    const s1Key = watchedEntryKey({ kind: "season", itemId: show.id, seasonId: s1.id });
    const previewRes = await send("/watched/delete-files", { entries: s1Key });
    expect(previewRes.status).toBe(200);
    const html = await previewRes.text();

    expect(html).toContain("<strong>Keep:</strong> SpanNames.Season 1-3.2160p");
    expect(html).toContain("<strong>Keep:</strong> SpanNames.S01.to.S03.2160p");
    expect(html).not.toContain("<strong>Cancel:</strong>");
    expect(html).toContain("Still holds: S02E02, S02E03, S03E01.");
    expect(html).not.toContain("S03E01, S02E02");
  });
});
