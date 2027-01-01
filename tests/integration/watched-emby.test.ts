import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createLibraryRepository, createLogger, createSettingsService, runMigrations } from "../../src/core";
import { createEventBus } from "../../src/core/events";
import { createMediaServers } from "../../src/core/media-servers/servers";
import { MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import { APP_SETTINGS } from "../../src/core/settings";
import { setWatchedAccountIds, WATCHED_MIN_AGE_KEY, watchedServerKeys } from "../../src/core/watched/settings";
import { listWatchedTitles } from "../../src/core/watched/watched-titles";
import { ALL_MODULES } from "../../src/modules";
import { mediaServerRoutes } from "../../src/ui/routes/media-server-routes";
import { withWatchedRoutes } from "../../src/ui/routes/watched-routes";
import { Elysia } from "elysia";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const JF_KEY = "jf-multi-key";
const EMBY_KEY = "emby-multi-key";
const JF_KEYS = mediaServerKeys("jellyfin");
const EMBY_KEYS = mediaServerKeys("emby");
const JF_WATCHED = watchedServerKeys("jellyfin");
const EMBY_WATCHED = watchedServerKeys("emby");
const NOW_MS = Date.parse("2027-06-15T12:00:00.000Z");
const daysAgo = (days: number): string => new Date(NOW_MS - days * 86_400_000).toISOString();

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- stop servers before closing databases
    await cleanup();
  }
});

interface FakeServerUser {
  readonly Id: string;
  readonly Name: string;
  readonly Policy?: { readonly IsDisabled?: boolean };
}

interface FakeServerItem {
  readonly Id: string;
  readonly Type: "Movie" | "Episode";
  readonly Path: string;
  readonly UserData?: {
    readonly Played?: boolean;
    readonly PlaybackPositionTicks?: number;
    readonly LastPlayedDate?: string;
  };
}

interface FakeMediaServerState {
  status: number;
  users: FakeServerUser[];
  itemsByUser: Record<string, readonly FakeServerItem[]>;
  requests: string[];
}

function startFakeJellyfin(): { readonly baseUrl: string; readonly state: FakeMediaServerState } {
  const state: FakeMediaServerState = { status: 200, users: [], itemsByUser: {}, requests: [] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (request.headers.get("authorization") !== `MediaBrowser Token=${JSON.stringify(JF_KEY)}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      if (state.status !== 200) {
        return new Response("down", { status: state.status });
      }
      if (url.pathname === "/Library/VirtualFolders") {
        return Response.json([
          { Name: "Movies", ItemId: "m1", Locations: ["/jf/movies"] },
          { Name: "Shows", ItemId: "t1", Locations: ["/jf/tv"] },
        ]);
      }
      if (url.pathname === "/Users") {
        return Response.json(state.users);
      }
      if (url.pathname === "/Items") {
        const userId = url.searchParams.get("userId") ?? "";
        const items = state.itemsByUser[userId] ?? [];
        return Response.json({ Items: items, TotalRecordCount: items.length });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(async () => server.stop(true));
  return { baseUrl: `http://127.0.0.1:${String(server.port)}`, state };
}

function startFakeEmby(): { readonly baseUrl: string; readonly state: FakeMediaServerState } {
  const state: FakeMediaServerState = { status: 200, users: [], itemsByUser: {}, requests: [] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (request.headers.get("x-emby-token") !== EMBY_KEY) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      if (state.status !== 200) {
        return new Response("down", { status: state.status });
      }
      if (url.pathname === "/Library/VirtualFolders") {
        return Response.json([
          { Name: "Movies", ItemId: "em1", Locations: ["/emby/movies"] },
          { Name: "Shows", ItemId: "et1", Locations: ["/emby/tv"] },
        ]);
      }
      if (url.pathname === "/Users/Query") {
        const active =
          url.searchParams.get("IsDisabled") === "false"
            ? state.users.filter((user) => user.Policy?.IsDisabled !== true)
            : state.users;
        return Response.json({ Items: active, TotalRecordCount: active.length });
      }
      const match = /^\/Users\/(?<userId>[^/]+)\/Items$/u.exec(url.pathname);
      if (match?.groups?.userId !== undefined) {
        const userId = decodeURIComponent(match.groups.userId);
        const items = state.itemsByUser[userId] ?? [];
        return Response.json({ Items: items, TotalRecordCount: items.length });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(async () => server.stop(true));
  return { baseUrl: `http://127.0.0.1:${String(server.port)}`, state };
}

interface Harness {
  readonly db: Database;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly mediaServers: ReturnType<typeof createMediaServers>;
  readonly jellyfin: FakeMediaServerState;
  readonly emby: FakeMediaServerState;
  readonly logs: string[];
  readonly send: (url: string, form?: URLSearchParams | Record<string, string>) => Promise<Response>;
}

function boot(options: { readonly connectJellyfin?: boolean } = {}): Harness {
  const jf = startFakeJellyfin();
  const em = startFakeEmby();
  const { db, close } = createTestDatabase("cevarr-watched-emby-");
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
  settings.set(EMBY_KEYS.baseUrl, em.baseUrl);
  settings.set(EMBY_KEYS.apiKey, EMBY_KEY);
  if (options.connectJellyfin === true) {
    settings.set(JF_KEYS.baseUrl, jf.baseUrl);
    settings.set(JF_KEYS.apiKey, JF_KEY);
  }

  const library = createLibraryRepository(db);
  library.addRootFolder("movies", "/media/movies");
  library.addRootFolder("tv", "/media/tv");

  const bus = createEventBus();
  const activeManifests = ALL_MODULES.filter((manifest) => manifest.id === "movies" || manifest.id === "tv");
  const mediaServers = createMediaServers({ db, settings, logger, bus, modules: ["movies", "tv"] });
  cleanups.push(mediaServers.stop);

  const app = new Elysia().use(mediaServerRoutes({ settings, modules: activeManifests }, mediaServers.list));
  withWatchedRoutes(app, {
    db,
    settings,
    modules: activeManifests,
    mediaServers: mediaServers.list,
    nowMs: () => NOW_MS,
  });

  return {
    db,
    settings,
    library,
    mediaServers,
    jellyfin: jf.state,
    emby: em.state,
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

function seedMovie(
  db: Database,
  library: ReturnType<typeof createLibraryRepository>,
  options: { readonly title: string; readonly providerId: string; readonly relPath: string; readonly size: number },
): number {
  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: options.title,
    sortTitle: options.title,
    year: 2024,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: options.providerId,
    monitor: true,
    rootFolderId: null,
    folderPath: `/media/movies/${options.title}`,
  });
  db.prepare("INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?)").run(
    item.id,
    `/media/movies/${options.relPath}`,
    options.relPath,
    options.size,
    "2026-01-01T00:00:00.000Z",
  );
  return item.id;
}

describe("Emby watched suggestions opt-in and settings", () => {
  test("off means off by default for Emby, lets admin opt in and save accounts independently, and keeps Plex unsupported", async () => {
    const { emby, settings, send, logs } = boot({ connectJellyfin: true });
    emby.users = [
      { Id: "e-bob", Name: 'Bob & "Guest"' },
      { Id: "e-dis", Name: "Disabled", Policy: { IsDisabled: true } },
    ];
    settings.set(JF_WATCHED.enabled, "false");
    setWatchedAccountIds(settings, "jellyfin", ["jf-existing"]);

    // Off by default -> /watched is 404 and Emby is never queried.
    const offRes = await send("/watched");
    expect(offRes.status).toBe(404);
    expect(emby.requests).toEqual([]);
    const plexRes = await send("/media-servers/plex/watched/enabled", { enabled: "true" });
    expect(plexRes.status).toBe(404);

    // Turning on watched suggestions for Emby enables the Emby panel on /media-servers with none ticked at first.
    const enableRes = await send("/media-servers/emby/watched/enabled", { enabled: "true" });
    expect(enableRes.status).toBe(303);
    const pageRes = await send("/media-servers");
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain('aria-label="Watched suggestions for Emby"');
    expect(pageHtml).toContain("Bob &amp; &quot;Guest&quot;");
    expect(pageHtml).not.toContain("&amp;amp;");
    expect(pageHtml).not.toContain("Disabled");
    expect(pageHtml).not.toContain("checked");

    // Saving Emby watched settings preserves Jellyfin's saved account selection.
    const saveForm = new URLSearchParams();
    saveForm.append("accounts", "e-bob");
    saveForm.append("accounts", "unknown-id");
    saveForm.set("minAgeDays", "14");
    const saveRes = await send("/media-servers/emby/watched", saveForm);
    expect(saveRes.status).toBe(303);
    expect(settings.get(EMBY_WATCHED.users)).toBe(JSON.stringify(["e-bob"]));
    expect(settings.get(JF_WATCHED.users)).toBe(JSON.stringify(["jf-existing"]));
    expect(settings.get(WATCHED_MIN_AGE_KEY)).toBe("14");

    // Privacy: no account names in logs.
    expect(logs.join("\n")).not.toContain("Bob");
  });

  test("lists watched movies and completed seasons from Emby alone and protects unlinked member requests", async () => {
    const { db, library, settings, emby, send, logs } = boot();
    emby.users = [{ Id: "e-alice", Name: "Alice EmbySecret" }];
    settings.set(EMBY_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "emby", ["e-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "30");

    seedMovie(db, library, { title: "Arrival", providerId: "329865", relPath: "Arrival/Arrival.mkv", size: 8_000_000 });
    seedMovie(db, library, { title: "RequestedFilm", providerId: "550", relPath: "Req/Req.mkv", size: 9_000_000 });

    // Unlinked member requested RequestedFilm -> Emby watch cannot prove requester watched it, so it stays excluded.
    db.prepare(
      "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (2, 'carol', 'h', 'member', ?)",
    ).run("2026-01-01T00:00:00.000Z");
    db.prepare(
      "INSERT INTO requests (user_id, library, type, provider_id, title, created_at, decided_at, refusal) VALUES (2, 'movies', 'movie', '550', 'RequestedFilm', ?, ?, NULL)",
    ).run("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");

    // Completed TV Season 1 on Emby.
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
      folderPath: "/media/tv/Andor",
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const ep1 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2022-09-21', 1) RETURNING id",
      )
      .get(show.id, s1.id) as { id: number };
    const mf1 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(
        show.id,
        "/media/tv/Andor/Season 1/S01E01.mkv",
        "Andor/Season 1/S01E01.mkv",
        12_000_000,
        "2026-01-01T00:00:00.000Z",
      ) as {
      id: number;
    };
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf1.id, ep1.id);

    emby.itemsByUser["e-alice"] = [
      {
        Id: "1",
        Type: "Movie",
        Path: "/emby/movies/Arrival/Arrival.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(45) },
      },
      {
        Id: "2",
        Type: "Movie",
        Path: "/emby/movies/Req/Req.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
      {
        Id: "3",
        Type: "Episode",
        Path: "/emby/tv/Andor/Season 1/S01E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(40) },
      },
    ];

    const res = await send("/watched");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Andor");
    expect(html).toContain("Season 1");
    expect(html).toContain("Arrival");
    expect(html).not.toContain("RequestedFilm");
    expect(html).not.toContain("Alice EmbySecret");
    expect(html.indexOf("Andor")).toBeLessThan(html.indexOf("Arrival"));
    expect(logs.join("\n")).not.toContain("Alice EmbySecret");
  });
});

describe("Combined Jellyfin and Emby watched evaluation", () => {
  test("aggregates watchers across Jellyfin and Emby, excludes cross-server in-progress or ambiguous items, and blocks suggestions when Emby is down", async () => {
    const { db, library, settings, mediaServers, jellyfin, emby, send } = boot({ connectJellyfin: true });
    jellyfin.users = [{ Id: "jf-alice", Name: "Alice" }];
    emby.users = [{ Id: "emby-bob", Name: "Bob" }];
    settings.set(JF_WATCHED.enabled, "true");
    settings.set(EMBY_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["jf-alice"]);
    setWatchedAccountIds(settings, "emby", ["emby-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "30");

    // Linked Jellyfin member requested SharedFilm and watched it on Jellyfin while Bob also watched on Emby.
    db.prepare(
      "INSERT INTO users (id, username, password_hash, role, jellyfin_id, created_at) VALUES (2, 'alice', 'h', 'member', 'jf-alice', ?)",
    ).run("2026-01-01T00:00:00.000Z");
    db.prepare(
      "INSERT INTO requests (user_id, library, type, provider_id, title, created_at, decided_at, refusal) VALUES (2, 'movies', 'movie', '100', 'SharedFilm', ?, ?, NULL)",
    ).run("2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");

    seedMovie(db, library, { title: "SharedFilm", providerId: "100", relPath: "Shared/Shared.mkv", size: 10_000_000 });
    seedMovie(db, library, { title: "InProgressOnEmby", providerId: "101", relPath: "Mid/Mid.mkv", size: 9_000_000 });
    seedMovie(db, library, { title: "AmbiguousOnEmby", providerId: "102", relPath: "Amb/Amb.mkv", size: 8_000_000 });

    // TV Season 1 watched to the end on Jellyfin, but mid-season (E1 only) on Emby -> excluded.
    const show = library.upsertItem({
      module: "tv",
      type: "series",
      title: "MidSeasonOnEmby",
      sortTitle: "MidSeasonOnEmby",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "99001",
      monitor: true,
      rootFolderId: null,
      folderPath: "/media/tv/MidSeasonOnEmby",
    });
    db.prepare("INSERT INTO series (item_id) VALUES (?)").run(show.id);
    const s1 = db
      .prepare(
        "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, 1, 'Season 1', 1) RETURNING id",
      )
      .get(show.id) as { id: number };
    const ep1 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 1, 'E1', '2023-01-01', 1) RETURNING id",
      )
      .get(show.id, s1.id) as { id: number };
    const ep2 = db
      .prepare(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, 2, 'E2', '2023-01-08', 1) RETURNING id",
      )
      .get(show.id, s1.id) as { id: number };
    const mf1 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(
        show.id,
        "/media/tv/MidSeasonOnEmby/Season 1/S01E01.mkv",
        "MidSeasonOnEmby/Season 1/S01E01.mkv",
        5_000_000,
        "2026-01-01T00:00:00.000Z",
      ) as { id: number };
    const mf2 = db
      .prepare(
        "INSERT INTO media_files (item_id, path, relative_path, size, imported_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .get(
        show.id,
        "/media/tv/MidSeasonOnEmby/Season 1/S01E02.mkv",
        "MidSeasonOnEmby/Season 1/S01E02.mkv",
        5_000_000,
        "2026-01-01T00:00:00.000Z",
      ) as { id: number };
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf1.id, ep1.id);
    db.prepare("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)").run(mf2.id, ep2.id);

    jellyfin.itemsByUser["jf-alice"] = [
      {
        Id: "j1",
        Type: "Movie",
        Path: "/jf/movies/Shared/Shared.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
      {
        Id: "j2",
        Type: "Movie",
        Path: "/jf/movies/Mid/Mid.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
      {
        Id: "j3",
        Type: "Movie",
        Path: "/jf/movies/Amb/Amb.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
      {
        Id: "j4",
        Type: "Episode",
        Path: "/jf/tv/MidSeasonOnEmby/Season 1/S01E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
      {
        Id: "j5",
        Type: "Episode",
        Path: "/jf/tv/MidSeasonOnEmby/Season 1/S01E02.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(50) },
      },
    ];
    emby.itemsByUser["emby-bob"] = [
      {
        Id: "e1",
        Type: "Movie",
        Path: "/emby/movies/Shared/Shared.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(35) },
      },
      {
        Id: "e2",
        Type: "Movie",
        Path: "/emby/movies/Mid/Mid.mkv",
        UserData: { Played: false, PlaybackPositionTicks: 600_000_000 },
      },
      {
        Id: "e3",
        Type: "Movie",
        Path: "/emby/movies/Amb/Amb.mkv",
      },
      {
        Id: "e4",
        Type: "Episode",
        Path: "/emby/tv/MidSeasonOnEmby/Season 1/S01E01.mkv",
        UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: daysAgo(40) },
      },
      {
        Id: "e5",
        Type: "Episode",
        Path: "/emby/tv/MidSeasonOnEmby/Season 1/S01E02.mkv",
        UserData: { Played: false, PlaybackPositionTicks: 0 },
      },
    ];

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies", "tv"],
      nowMs: NOW_MS,
    });
    expect(report.unreachableServers).toEqual([]);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]?.title).toBe("SharedFilm");
    expect(report.entries[0]?.watchedBy).toBe(2);
    expect(report.entries[0]?.lastWatchedAt).toBe(daysAgo(35));

    // When Emby stops answering, nothing is suggested even though Jellyfin is up, and /media-servers isolates the error.
    emby.status = 503;
    const downRes = await send("/watched");
    const downHtml = await downRes.text();
    expect(downRes.status).toBe(200);
    expect(downHtml).toContain("A media server did not answer");
    expect(downHtml).toContain("Emby");
    expect(downHtml).not.toContain("SharedFilm");

    const serversPageRes = await send("/media-servers");
    const serversPageHtml = await serversPageRes.text();
    expect(serversPageHtml).toContain("Could not load accounts from Emby:");
    expect(serversPageHtml).toContain("Alice");

    // Switching watched suggestions off for Emby lets Jellyfin work again without contacting Emby.
    emby.requests.length = 0;
    settings.set(EMBY_WATCHED.enabled, "false");
    const jfOnly = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies", "tv"],
      nowMs: NOW_MS,
    });
    expect(jfOnly.unreachableServers).toEqual([]);
    expect(jfOnly.entries.map((entry) => entry.title)).toEqual([
      "MidSeasonOnEmby",
      "SharedFilm",
      "InProgressOnEmby",
      "AmbiguousOnEmby",
    ]);
    expect(emby.requests).toEqual([]);
  });
});
