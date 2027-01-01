import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createLogger, createSettingsService, runMigrations } from "../../src/core";
import { createAuthService } from "../../src/core/auth/auth";
import { addJellyfinMember, addMember } from "../../src/core/auth/members";
import { createEventBus } from "../../src/core/events";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createMediaServers } from "../../src/core/media-servers/servers";
import { MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import { APP_SETTINGS } from "../../src/core/settings";
import { buildLocalFileIndex, matchAccountWatchStates } from "../../src/core/watched/match";
import {
  DEFAULT_WATCHED_MIN_AGE_DAYS,
  MAX_WATCHED_MIN_AGE_DAYS,
  parseWatchedMinAgeDays,
  setWatchedAccountIds,
  WATCHED_MIN_AGE_KEY,
  watchedAccountIds,
  watchedMinAgeDays,
  watchedServerKeys,
} from "../../src/core/watched/settings";
import { listWatchedTitles } from "../../src/core/watched/watched-titles";
import { ALL_MODULES } from "../../src/modules";
import { mediaServerRoutes } from "../../src/ui/routes/media-server-routes";
import { withWatchedRoutes } from "../../src/ui/routes/watched-routes";
import { Elysia } from "elysia";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const API_KEY = "jf-watched-test-key";
const JF_KEYS = mediaServerKeys("jellyfin");
const JF_WATCHED = watchedServerKeys("jellyfin");
const NOW_MS = Date.parse("2027-06-15T12:00:00.000Z");
const DAY_MS = 86_400_000;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- stop servers before closing databases
    await cleanup();
  }
});

interface FakeJellyfinUser {
  readonly Id: string;
  readonly Name: string;
  readonly Policy?: { readonly IsDisabled?: boolean };
}

interface FakeJellyfinItem {
  readonly Id: string;
  readonly Type: "Movie" | "Episode";
  readonly Path: string;
  readonly MediaSources?: readonly { readonly Path?: string }[];
  readonly UserData?: {
    readonly Played?: boolean;
    readonly PlaybackPositionTicks?: number;
    readonly LastPlayedDate?: string;
  };
}

interface FakeJellyfin {
  readonly url: string;
  readonly requests: string[];
  status: number;
  pageSizeCap: number | null;
  totalOverride: number | null;
  folders: readonly { readonly Name: string; readonly ItemId: string; readonly Locations: readonly string[] }[];
  users: readonly FakeJellyfinUser[];
  itemsByUser: Record<string, readonly FakeJellyfinItem[]>;
}

function startFakeJellyfin(): FakeJellyfin {
  const fake: FakeJellyfin = {
    url: "",
    requests: [],
    status: 200,
    pageSizeCap: null,
    totalOverride: null,
    folders: [
      { Name: "Movies", ItemId: "lib-m", Locations: ["/jf/movies"] },
      { Name: "Shows", ItemId: "lib-tv", Locations: ["/jf/tv"] },
    ],
    users: [
      { Id: "u-alice", Name: "Alice & Friends" },
      { Id: "u-bob", Name: 'Bob "Viewer"' },
      { Id: "u-disabled", Name: "Old Guest", Policy: { IsDisabled: true } },
    ],
    itemsByUser: {},
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      const url = new URL(request.url);
      fake.requests.push(`${url.pathname}${url.search}`);
      if (fake.status !== 200) {
        return new Response("upstream error", { status: fake.status });
      }
      if (request.headers.get("authorization") !== `MediaBrowser Token="${API_KEY}"`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.pathname === "/Library/VirtualFolders") {
        return Response.json(fake.folders);
      }
      if (url.pathname === "/Users") {
        return Response.json(fake.users);
      }
      if (url.pathname === "/Items") {
        const userId = url.searchParams.get("userId") ?? "";
        const all = fake.itemsByUser[userId] ?? [];
        const start = Number(url.searchParams.get("StartIndex") ?? "0");
        const requestedLimit = Number(url.searchParams.get("Limit") ?? "500");
        const limit = fake.pageSizeCap === null ? requestedLimit : Math.min(requestedLimit, fake.pageSizeCap);
        const slice = all.slice(start, start + limit);
        return Response.json({
          Items: slice,
          TotalRecordCount: fake.totalOverride ?? all.length,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(async () => server.stop(true));
  return Object.assign(fake, { url: `http://127.0.0.1:${String(server.port)}` });
}

interface Harness {
  readonly db: Database;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly jellyfin: FakeJellyfin;
  readonly mediaServers: ReturnType<typeof createMediaServers>;
  readonly logs: string[];
  readonly send: (url: string, form?: URLSearchParams | Record<string, string>) => Promise<Response>;
}

function boot(options: { readonly modules?: readonly string[]; readonly nowMs?: number } = {}): Harness {
  const { modules = ["movies", "tv", "anime"], nowMs = NOW_MS } = options;
  const jellyfin = startFakeJellyfin();
  const { db, close } = createTestDatabase("cevarr-watched-");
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
  settings.set(JF_KEYS.baseUrl, jellyfin.url);
  settings.set(JF_KEYS.apiKey, API_KEY);

  const bus = createEventBus();
  const library = createLibraryRepository(db);
  library.addRootFolder("movies", "/media/movies");
  library.addRootFolder("tv", "/media/tv");

  const mediaServers = createMediaServers({ db, settings, logger, bus, modules });
  cleanups.push(mediaServers.stop);

  const activeManifests = ALL_MODULES.filter((manifest) => modules.includes(manifest.id));
  const app = new Elysia().use(mediaServerRoutes({ settings, modules: activeManifests }, mediaServers.list));
  withWatchedRoutes(app, {
    db,
    settings,
    mediaServers: mediaServers.list,
    modules: activeManifests,
    nowMs: () => nowMs,
  });

  return {
    db,
    settings,
    library,
    jellyfin,
    mediaServers,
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

function addMovieWithFiles(
  db: Database,
  library: ReturnType<typeof createLibraryRepository>,
  options: {
    readonly title: string;
    readonly year?: number | null;
    readonly providerId: string;
    readonly files: readonly { readonly path: string; readonly size: number }[];
  },
): number {
  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: options.title,
    sortTitle: options.title,
    year: options.year ?? 2024,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: options.providerId,
    monitor: true,
    rootFolderId: null,
    folderPath: "/media/movies",
  });
  for (const file of options.files) {
    db.prepare(
      `INSERT INTO media_files (item_id, path, relative_path, size, imported_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(item.id, file.path, file.path.replace("/media/movies/", ""), file.size, "2026-01-01T00:00:00.000Z");
  }
  return item.id;
}

function addSeriesWithSeasons(
  db: Database,
  library: ReturnType<typeof createLibraryRepository>,
  options: {
    readonly title: string;
    readonly providerId: string;
    readonly seasons: readonly {
      readonly seasonNumber: number;
      readonly episodes: readonly {
        readonly episodeNumber: number;
        readonly airDate: string | null;
        readonly monitored?: boolean;
        readonly files?: readonly { readonly path: string; readonly size: number }[];
      }[];
    }[];
  },
): { readonly itemId: number; readonly seasonIds: ReadonlyMap<number, number> } {
  const item = library.upsertItem({
    module: "tv",
    type: "series",
    title: options.title,
    sortTitle: options.title,
    year: 2023,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: options.providerId,
    monitor: true,
    rootFolderId: null,
    folderPath: "/media/tv",
  });
  db.prepare(`INSERT INTO series (item_id) VALUES (?)`).run(item.id);
  const seasonIds = new Map<number, number>();
  const fileIdByPath = new Map<string, number>();

  for (const season of options.seasons) {
    const seasonRow = db
      .prepare(`INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, ?, ?, 1) RETURNING id`)
      .get(item.id, season.seasonNumber, `Season ${String(season.seasonNumber)}`) as { id: number };
    seasonIds.set(season.seasonNumber, seasonRow.id);

    for (const ep of season.episodes) {
      const epRow = db
        .prepare(
          `INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          item.id,
          seasonRow.id,
          ep.episodeNumber,
          `Episode ${String(ep.episodeNumber)}`,
          ep.airDate,
          ep.monitored === false ? 0 : 1,
        ) as { id: number };
      for (const file of ep.files ?? []) {
        let mediaFileId = fileIdByPath.get(file.path);
        if (mediaFileId === undefined) {
          const mfRow = db
            .prepare(
              `INSERT INTO media_files (item_id, path, relative_path, size, imported_at)
               VALUES (?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(item.id, file.path, file.path.replace("/media/tv/", ""), file.size, "2026-01-01T00:00:00.000Z") as {
            id: number;
          };
          mediaFileId = mfRow.id;
          fileIdByPath.set(file.path, mediaFileId);
        }
        db.prepare(`INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)`).run(mediaFileId, epRow.id);
      }
    }
  }
  return { itemId: item.id, seasonIds };
}

function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.getSetCookie().join(";"));
}

describe("watched settings parsing and off-means-off", () => {
  test("parses exact bounds and rejects malformed values without throwing", () => {
    expect(parseWatchedMinAgeDays("0")).toBe(0);
    expect(parseWatchedMinAgeDays(String(MAX_WATCHED_MIN_AGE_DAYS))).toBe(MAX_WATCHED_MIN_AGE_DAYS);
    expect(parseWatchedMinAgeDays(String(MAX_WATCHED_MIN_AGE_DAYS + 1))).toBeNull();
    expect(parseWatchedMinAgeDays("-1")).toBeNull();
    expect(parseWatchedMinAgeDays("1.5")).toBeNull();
    expect(parseWatchedMinAgeDays("abc")).toBeNull();
    expect(parseWatchedMinAgeDays("")).toBeNull();

    const { settings } = boot();
    settings.set(JF_WATCHED.users, "{broken json");
    settings.set(WATCHED_MIN_AGE_KEY, "not-a-number");
    expect(watchedAccountIds(settings, "jellyfin")).toEqual([]);
    expect(watchedMinAgeDays(settings)).toBe(DEFAULT_WATCHED_MIN_AGE_DAYS);
  });

  test("off by default leaves no page, no nav link, and sends no Jellyfin requests", async () => {
    const { send, jellyfin } = boot();

    const watchedPage = await send("/watched");
    const postDays = await send("/watched/days", { minAgeDays: "10" });
    const serversPage = await send("/media-servers");
    const serversHtml = await serversPage.text();

    expect(watchedPage.status).toBe(404);
    expect(postDays.status).toBe(404);
    expect(serversPage.status).toBe(200);
    expect(serversHtml).not.toContain('href="/watched"');
    expect(serversHtml).toContain("Turn on watched suggestions");
    expect(jellyfin.requests).toEqual([]);
  });

  test("turning Jellyfin off hides /watched immediately without losing saved accounts", async () => {
    const { send, settings } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);

    const before = await send("/watched");
    expect(before.status).toBe(200);
    await send("/media-servers/jellyfin/enabled", { enabled: "false" });
    const after = await send("/watched");
    expect(after.status).toBe(404);
    expect(watchedAccountIds(settings, "jellyfin")).toEqual(["u-alice"]);
  });

  test("music-only install does not expose watched suggestions", async () => {
    const { send } = boot({ modules: ["music"] });

    const serversRes = await send("/media-servers");
    const serversHtml = await serversRes.text();
    const toggle = await send("/media-servers/jellyfin/watched/enabled", { enabled: "true" });

    expect(serversHtml).not.toContain("Turn on watched suggestions");
    expect(toggle.status).toBe(404);
  });
});

describe("per-server watched configuration on /media-servers", () => {
  test("turns on with none ticked, escapes names safely, validates days, and deduplicates accounts", async () => {
    const { send, settings, jellyfin } = boot();

    const enabled = await send("/media-servers/jellyfin/watched/enabled", { enabled: "true" });
    expect(enabled.status).toBe(303);
    expect(flashOf(enabled)).toContain("Watched suggestions are on for Jellyfin.");

    const serversRes = await send("/media-servers");
    const html = await serversRes.text();
    expect(html).toContain('href="/watched"');
    expect(html).toContain("Alice &amp; Friends");
    expect(html).toContain("Bob &quot;Viewer&quot;");
    expect(html).not.toContain("Old Guest");
    expect(html).not.toContain("checked");

    // Reject out-of-bounds days without overwriting saved settings.
    const badDays = await send("/media-servers/jellyfin/watched", {
      minAgeDays: String(MAX_WATCHED_MIN_AGE_DAYS + 1),
      accounts: "u-alice",
    });
    expect(flashOf(badDays)).toContain("between 0 and 3650");
    expect(watchedAccountIds(settings, "jellyfin")).toEqual([]);

    // Save duplicate valid IDs + unknown ID: deduplicated and filtered against live Jellyfin accounts.
    const form = new URLSearchParams();
    form.append("accounts", "u-alice");
    form.append("accounts", "u-alice");
    form.append("accounts", "u-disabled");
    form.append("accounts", "nonexistent");
    form.set("minAgeDays", "14");
    const saved = await send("/media-servers/jellyfin/watched", form);

    expect(flashOf(saved)).toContain("1 account, 14 days");
    expect(watchedAccountIds(settings, "jellyfin")).toEqual(["u-alice"]);
    expect(watchedMinAgeDays(settings)).toBe(14);
    expect(jellyfin.requests.some((req) => req.startsWith("/Items"))).toBeFalse();
  });

  test("unreachable Jellyfin on /media-servers does not crash or wipe saved accounts", async () => {
    const { send, settings, jellyfin } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    jellyfin.status = 503;

    const pageRes = await send("/media-servers");
    const html = await pageRes.text();
    const saveRes = await send("/media-servers/jellyfin/watched", { minAgeDays: "10" });

    expect(pageRes.status).toBe(200);
    expect(html).toContain("Could not load accounts from Jellyfin");
    expect(html).not.toContain("Save watched settings");
    expect(flashOf(saveRes)).toContain("Could not verify accounts");
    expect(watchedAccountIds(settings, "jellyfin")).toEqual(["u-alice"]);
  });
});

describe("watched titles rules, sorting, matching, and privacy", () => {
  test("lists watched movies largest-first, enforces exact age boundary, hides names from page and logs", async () => {
    const { db, library, settings, jellyfin, send, logs } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "30");

    const exact30DaysAgo = new Date(NOW_MS - 30 * DAY_MS).toISOString();
    const justUnder30DaysAgo = new Date(NOW_MS - 30 * DAY_MS + 1000).toISOString();
    const sixtyDaysAgo = new Date(NOW_MS - 60 * DAY_MS).toISOString();

    addMovieWithFiles(db, library, {
      title: "Small Old Movie",
      providerId: "101",
      files: [{ path: "/media/movies/Small/small.mkv", size: 2_000_000_000 }],
    });
    addMovieWithFiles(db, library, {
      title: 'Big & "Classic" Movie',
      providerId: "102",
      files: [{ path: "/media/movies/Big/big.mkv", size: 15_000_000_000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Too Recent Movie",
      providerId: "103",
      files: [{ path: "/media/movies/Recent/recent.mkv", size: 20_000_000_000 }],
    });
    addMovieWithFiles(db, library, {
      title: "In Progress Movie",
      providerId: "104",
      files: [{ path: "/media/movies/Mid/mid.mkv", size: 30_000_000_000 }],
    });

    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "1",
          Type: "Movie",
          Path: "/jf/movies/Small/small.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: exact30DaysAgo },
        },
        {
          Id: "2",
          Type: "Movie",
          Path: "/jf/movies/Big/big.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: sixtyDaysAgo },
        },
        {
          Id: "3",
          Type: "Movie",
          Path: "/jf/movies/Recent/recent.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: justUnder30DaysAgo },
        },
        {
          Id: "4",
          Type: "Movie",
          Path: "/jf/movies/Mid/mid.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: sixtyDaysAgo },
        },
      ],
      "u-bob": [
        {
          Id: "2",
          Type: "Movie",
          Path: "/jf/movies/Big/big.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: exact30DaysAgo },
        },
        {
          Id: "4",
          Type: "Movie",
          Path: "/jf/movies/Mid/mid.mkv",
          UserData: { Played: false, PlaybackPositionTicks: 500_000 },
        },
      ],
    };

    const res = await send("/watched");
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("Big &amp; &quot;Classic&quot; Movie");
    expect(html).toContain("Small Old Movie");
    expect(html).not.toContain("Too Recent Movie");
    expect(html).not.toContain("In Progress Movie");
    // Largest first.
    expect(html.indexOf("Big &amp; &quot;Classic&quot; Movie")).toBeLessThan(html.indexOf("Small Old Movie"));
    // Shows counts, NEVER account names, and logs nothing about watched history.
    expect(html).toContain("2 people");
    expect(html).toContain("1 person");
    expect(html).not.toContain("Alice");
    expect(html).not.toContain("Bob");
    expect(logs.join("\n")).not.toContain("Alice");
    expect(logs.join("\n")).not.toContain("Small Old Movie");
    expect(logs.join("\n")).not.toContain("Big");
  });

  test("handles series seasons: watched to end, mid-season exclusion, airing/monitored exclusion, and multi-episode size deduplication", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "10");

    const oldDate = new Date(NOW_MS - 20 * DAY_MS).toISOString();

    addSeriesWithSeasons(db, library, {
      title: "Space Drama",
      providerId: "201",
      seasons: [
        // Season 1: 2 episodes sharing ONE multi-episode file (4 GB) -> watched to end by Alice, untouched by Bob.
        {
          seasonNumber: 1,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2024-01-01",
              files: [{ path: "/media/tv/Space Drama/Season 1/S01E01-E02.mkv", size: 4_000_000_000 }],
            },
            {
              episodeNumber: 2,
              airDate: "2024-01-08",
              files: [{ path: "/media/tv/Space Drama/Season 1/S01E01-E02.mkv", size: 4_000_000_000 }],
            },
          ],
        },
        // Season 2: Alice finished both episodes, Bob watched E01 only -> Bob is in the middle of Season 2!
        {
          seasonNumber: 2,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2025-01-01",
              files: [{ path: "/media/tv/Space Drama/Season 2/S02E01.mkv", size: 3_000_000_000 }],
            },
            {
              episodeNumber: 2,
              airDate: "2025-01-08",
              files: [{ path: "/media/tv/Space Drama/Season 2/S02E02.mkv", size: 3_000_000_000 }],
            },
          ],
        },
        // Season 3: E01 has file and is watched, E02 is monitored with no file yet -> incomplete season!
        {
          seasonNumber: 3,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2026-01-01",
              files: [{ path: "/media/tv/Space Drama/Season 3/S03E01.mkv", size: 3_000_000_000 }],
            },
            {
              episodeNumber: 2,
              airDate: "2026-01-08",
              monitored: true,
              files: [],
            },
          ],
        },
      ],
    });

    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "e1",
          Type: "Episode",
          Path: "/jf/tv/Space Drama/Season 1/S01E01-E02.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
        {
          Id: "e2",
          Type: "Episode",
          Path: "/jf/tv/Space Drama/Season 2/S02E01.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
        {
          Id: "e3",
          Type: "Episode",
          Path: "/jf/tv/Space Drama/Season 2/S02E02.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
        {
          Id: "e4",
          Type: "Episode",
          Path: "/jf/tv/Space Drama/Season 3/S03E01.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
      ],
      "u-bob": [
        {
          Id: "e2",
          Type: "Episode",
          Path: "/jf/tv/Space Drama/Season 2/S02E01.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies", "tv"],
      nowMs: NOW_MS,
    });

    expect(report.entries).toHaveLength(1);
    const [entry] = report.entries;
    expect(entry).toMatchObject({
      kind: "season",
      title: "Space Drama",
      seasonNumber: 1,
      seasonLabel: "Season 1",
      episodeCount: 2,
      // Counted once despite linking 2 episodes.
      sizeBytes: 4_000_000_000,
      watchedBy: 1,
    });
  });

  test("excludes titles a member asked for and has not watched (including unlinked members), but allows refused requests", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    const auth = createAuthService();
    await auth.createAdmin(db, "admin", "correct-horse");
    addJellyfinMember(db, { id: "u-bob", name: "bob" });
    await addMember(db, "localmember", "secret-pass");

    const bobRow = db.query<{ id: string }, [string]>("SELECT id FROM users WHERE username = ?").get("bob");
    const localRow = db.query<{ id: string }, [string]>("SELECT id FROM users WHERE username = ?").get("localmember");
    if (bobRow === null || localRow === null) {
      throw new Error("expected test member rows");
    }

    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");

    addMovieWithFiles(db, library, {
      title: "Bob Watched His Request",
      providerId: "301",
      files: [{ path: "/media/movies/M1/m1.mkv", size: 1000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Bob Did Not Watch His Request",
      providerId: "302",
      files: [{ path: "/media/movies/M2/m2.mkv", size: 2000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Local Member Requested",
      providerId: "303",
      files: [{ path: "/media/movies/M3/m3.mkv", size: 3000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Refused Request Still Eligible",
      providerId: "304",
      files: [{ path: "/media/movies/M4/m4.mkv", size: 4000 }],
    });

    const insertReq = db.prepare(
      `INSERT INTO requests (user_id, library, type, provider_id, title, created_at, decided_at, refusal)
       VALUES (?, 'movies', 'movie', ?, ?, '2026-01-01T00:00:00.000Z', ?, ?)`,
    );
    insertReq.run(bobRow.id, "301", "Bob Watched His Request", "2026-01-02T00:00:00.000Z", null);
    insertReq.run(bobRow.id, "302", "Bob Did Not Watch His Request", "2026-01-02T00:00:00.000Z", null);
    insertReq.run(localRow.id, "303", "Local Member Requested", "2026-01-02T00:00:00.000Z", null);
    insertReq.run(localRow.id, "304", "Refused Request Still Eligible", "2026-01-02T00:00:00.000Z", "No");

    const oldDate = new Date(NOW_MS - 40 * DAY_MS).toISOString();
    jellyfin.itemsByUser = {
      "u-alice": [
        { Id: "1", Type: "Movie", Path: "/jf/movies/M1/m1.mkv", UserData: { Played: true, LastPlayedDate: oldDate } },
        { Id: "2", Type: "Movie", Path: "/jf/movies/M2/m2.mkv", UserData: { Played: true, LastPlayedDate: oldDate } },
        { Id: "3", Type: "Movie", Path: "/jf/movies/M3/m3.mkv", UserData: { Played: true, LastPlayedDate: oldDate } },
        { Id: "4", Type: "Movie", Path: "/jf/movies/M4/m4.mkv", UserData: { Played: true, LastPlayedDate: oldDate } },
      ],
      "u-bob": [
        { Id: "1", Type: "Movie", Path: "/jf/movies/M1/m1.mkv", UserData: { Played: true, LastPlayedDate: oldDate } },
        { Id: "2", Type: "Movie", Path: "/jf/movies/M2/m2.mkv", UserData: { Played: false } },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    expect(report.entries.map((entry) => entry.title)).toEqual([
      "Refused Request Still Eligible",
      "Bob Watched His Request",
    ]);
  });

  test("leaves out ambiguous relative paths, missing UserData, and paginates multi-page Jellyfin results", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    library.addRootFolder("movies", "/media/movies-4k");
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");
    jellyfin.pageSizeCap = 2;

    // Two different Cevarr movies share the exact same relative path "Twin/movie.mkv" across two root folders.
    addMovieWithFiles(db, library, {
      title: "Ambiguous 1080p",
      providerId: "401",
      files: [{ path: "/media/movies/Twin/movie.mkv", size: 5000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Ambiguous 4K",
      providerId: "402",
      files: [{ path: "/media/movies-4k/Twin/movie.mkv", size: 10_000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Missing UserData Movie",
      providerId: "403",
      files: [{ path: "/media/movies/NoData/m.mkv", size: 6000 }],
    });
    addMovieWithFiles(db, library, {
      title: "Windows Path Match",
      providerId: "404",
      files: [{ path: "/media/movies/Win/win.mkv", size: 7000 }],
    });

    jellyfin.folders = [{ Name: "Movies", ItemId: "lib-m", Locations: ["/jf/movies", String.raw`D:\Media\Movies`] }];
    jellyfin.itemsByUser = {
      "u-alice": [
        { Id: "a1", Type: "Movie", Path: "/jf/movies/Twin/movie.mkv", UserData: { Played: true } },
        { Id: "a2", Type: "Movie", Path: "/jf/movies/NoData/m.mkv" },
        { Id: "a3", Type: "Movie", Path: String.raw`D:\Media\Movies\Win\win.mkv`, UserData: { Played: true } },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    expect(report.entries.map((entry) => entry.title)).toEqual(["Windows Path Match"]);
    expect(jellyfin.requests.filter((req) => req.startsWith("/Items?")).length).toBeGreaterThanOrEqual(2);
  });

  test("unreachable server counts as not known and renders alert instead of suggestions", async () => {
    const { db, library, settings, jellyfin, send } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    addMovieWithFiles(db, library, {
      title: "Must Stay Safe",
      providerId: "501",
      files: [{ path: "/media/movies/Safe/safe.mkv", size: 9000 }],
    });
    jellyfin.status = 500;

    const res = await send("/watched");
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("A media server did not answer");
    expect(html).toContain("Jellyfin");
    expect(html).not.toContain("Must Stay Safe");
  });

  test("truncated Jellyfin pagination is rejected as unreachable instead of returning partial state", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");
    addMovieWithFiles(db, library, {
      title: "Truncated Response Movie",
      providerId: "502",
      files: [{ path: "/media/movies/Trunc/t.mkv", size: 9000 }],
    });
    jellyfin.itemsByUser = {
      "u-alice": [{ Id: "1", Type: "Movie", Path: "/jf/movies/Trunc/t.mkv", UserData: { Played: true } }],
    };
    // Claims 10 items exist, but stops returning items after index 1.
    jellyfin.totalOverride = 10;

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    expect(report.entries).toEqual([]);
    expect(report.unreachableServers).toHaveLength(1);
    expect(report.unreachableServers[0]?.name).toBe("Jellyfin");
  });

  test("missing LastPlayedDate is excluded when minAgeDays > 0 and allowed when minAgeDays = 0", async () => {
    const { db, library, settings, jellyfin, mediaServers, send } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    addMovieWithFiles(db, library, {
      title: "Manual Mark Played",
      providerId: "601",
      files: [{ path: "/media/movies/Manual/m.mkv", size: 8000 }],
    });
    jellyfin.itemsByUser = {
      "u-alice": [{ Id: "1", Type: "Movie", Path: "/jf/movies/Manual/m.mkv", UserData: { Played: true } }],
    };

    settings.set(WATCHED_MIN_AGE_KEY, "1");
    const withWait = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });
    expect(withWait.entries).toEqual([]);

    const postZero = await send("/watched/days", { minAgeDays: "0" });
    expect(postZero.status).toBe(303);
    const withZero = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });
    expect(withZero.entries.map((entry) => entry.title)).toEqual(["Manual Mark Played"]);
    expect(withZero.entries[0]?.lastWatchedAt).toBeNull();
  });

  test("matches multi-version movies merged by Jellyfin via MediaSources", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "10");

    const oldDate = new Date(NOW_MS - 40 * DAY_MS).toISOString();
    addMovieWithFiles(db, library, {
      title: "Dune Dual Version",
      providerId: "701",
      files: [
        { path: "/media/movies/Dune/Dune - 1080p.mkv", size: 8_000_000_000 },
        { path: "/media/movies/Dune/Dune - 2160p.mkv", size: 22_000_000_000 },
      ],
    });
    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "mv1",
          Type: "Movie",
          Path: "/jf/movies/Dune/Dune - 1080p.mkv",
          MediaSources: [{ Path: "/jf/movies/Dune/Dune - 1080p.mkv" }, { Path: "/jf/movies/Dune/Dune - 2160p.mkv" }],
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({
      title: "Dune Dual Version",
      sizeBytes: 30_000_000_000,
      watchedBy: 1,
    });
  });

  test("omitted UserData for one account excludes the title even when another account watched it", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");

    const oldDate = new Date(NOW_MS - 40 * DAY_MS).toISOString();
    addMovieWithFiles(db, library, {
      title: "Partial UserData Movie",
      providerId: "702",
      files: [{ path: "/media/movies/Partial/p.mkv", size: 5_000_000 }],
    });
    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "p1",
          Type: "Movie",
          Path: "/jf/movies/Partial/p.mkv",
          UserData: { Played: true, LastPlayedDate: oldDate },
        },
      ],
      "u-bob": [{ Id: "p1", Type: "Movie", Path: "/jf/movies/Partial/p.mkv" }],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("ignores .NET DateTime.MinValue placeholder dates so they cannot bypass the wait window", async () => {
    const { db, library, settings, jellyfin, mediaServers, send } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "30");

    addMovieWithFiles(db, library, {
      title: "Imported NFO Watched",
      providerId: "703",
      files: [{ path: "/media/movies/Nfo/nfo.mkv", size: 4_000_000 }],
    });
    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "nfo1",
          Type: "Movie",
          Path: "/jf/movies/Nfo/nfo.mkv",
          UserData: { Played: true, LastPlayedDate: "0001-01-01T00:00:00.0000000Z" },
        },
      ],
    };

    const waited = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });
    expect(waited.entries).toEqual([]);

    settings.set(WATCHED_MIN_AGE_KEY, "0");
    const res = await send("/watched");
    const html = await res.text();
    expect(html).toContain("Imported NFO Watched");
    expect(html).not.toContain("740146");
  });

  test("checks season air dates in the configured time zone and treats empty airDate as unaired", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set("general.timezone", "America/New_York");
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");

    // 2027-06-15T01:00:00Z is 2027-06-14 21:00 in America/New_York.
    const nyEveningMs = Date.parse("2027-06-15T01:00:00.000Z");
    const oldDate = new Date(nyEveningMs - 10 * DAY_MS).toISOString();

    addSeriesWithSeasons(db, library, {
      title: "Timezone Show",
      providerId: "704",
      seasons: [
        // Unmonitored finale airs 2027-06-15 (tomorrow in New York, today in UTC) -> excluded.
        {
          seasonNumber: 1,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2027-06-01",
              files: [{ path: "/media/tv/TZ/S01E01.mkv", size: 1_000_000 }],
            },
            { episodeNumber: 2, airDate: "2027-06-15", monitored: false, files: [] },
          ],
        },
        // Unmonitored missing episode has empty airDate "" -> excluded.
        {
          seasonNumber: 2,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2027-05-01",
              files: [{ path: "/media/tv/TZ/S02E01.mkv", size: 1_000_000 }],
            },
            { episodeNumber: 2, airDate: "", monitored: false, files: [] },
          ],
        },
        // Unmonitored missing episode already aired 2027-06-14 in New York -> allowed.
        {
          seasonNumber: 3,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2027-06-01",
              files: [{ path: "/media/tv/TZ/S03E01.mkv", size: 1_000_000 }],
            },
            { episodeNumber: 2, airDate: "2027-06-14", monitored: false, files: [] },
          ],
        },
      ],
    });

    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "tz1",
          Type: "Episode",
          Path: "/jf/tv/TZ/S01E01.mkv",
          UserData: { Played: true, LastPlayedDate: oldDate },
        },
        {
          Id: "tz2",
          Type: "Episode",
          Path: "/jf/tv/TZ/S02E01.mkv",
          UserData: { Played: true, LastPlayedDate: oldDate },
        },
        {
          Id: "tz3",
          Type: "Episode",
          Path: "/jf/tv/TZ/S03E01.mkv",
          UserData: { Played: true, LastPlayedDate: oldDate },
        },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["tv"],
      nowMs: nyEveningMs,
    });

    expect(report.entries.map((entry) => (entry.kind === "season" ? entry.seasonNumber : 0))).toEqual([3]);
  });

  test("exact path match wins over relative-path collisions regardless of item order", () => {
    const index = buildLocalFileIndex(
      [{ id: 1, itemId: 10, path: "/media/movies/Show/file.mkv", size: 1_000_000 }],
      ["/media/movies"],
    );
    const relA = {
      path: "/alt1/Show/file.mkv",
      relPath: "Show/file.mkv",
      played: false,
      inProgress: false,
      lastPlayedAt: null,
    };
    const relB = {
      path: "/alt2/Show/file.mkv",
      relPath: "Show/file.mkv",
      played: true,
      inProgress: false,
      lastPlayedAt: null,
    };
    const exact = {
      path: "/media/movies/Show/file.mkv",
      relPath: "Show/file.mkv",
      played: true,
      inProgress: false,
      lastPlayedAt: null,
    };

    const relFirst = matchAccountWatchStates(index, [relA, relB, exact]);
    const exactFirst = matchAccountWatchStates(index, [exact, relA, relB]);

    expect(relFirst.states.get(1)?.played).toBeTrue();
    expect(relFirst.ambiguousFileIds.has(1)).toBeFalse();
    expect(exactFirst.states.get(1)?.played).toBeTrue();
    expect(exactFirst.ambiguousFileIds.has(1)).toBeFalse();
  });

  test("POST /watched/days refuses to write when watched suggestions are turned off mid-request", async () => {
    const { db, settings, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    settings.set(WATCHED_MIN_AGE_KEY, "30");

    const app = new Elysia();
    withWatchedRoutes(app, {
      db,
      settings,
      mediaServers: mediaServers.list,
      modules: ALL_MODULES.filter((manifest) => manifest.id === "movies"),
      nowMs: () => NOW_MS,
    });

    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller): void {
        // Turn watched off while the body is being streamed before formData() resolves.
        settings.set(JF_WATCHED.enabled, "false");
        controller.enqueue(new TextEncoder().encode("minAgeDays=5"));
        controller.close();
      },
    });
    const res = await app.handle(
      new Request("http://localhost/watched/days", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: bodyStream,
      }),
    );

    expect(res.status).toBe(404);
    expect(watchedMinAgeDays(settings)).toBe(30);
  });

  test("fetches /Library/VirtualFolders only once when loading multiple accounts in parallel", async () => {
    const { db, settings, jellyfin, mediaServers } = boot();
    jellyfin.users = [
      { Id: "u-1", Name: "One" },
      { Id: "u-2", Name: "Two" },
      { Id: "u-3", Name: "Three" },
      { Id: "u-4", Name: "Four" },
    ];
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-1", "u-2", "u-3", "u-4"]);

    await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies"],
      nowMs: NOW_MS,
    });

    const folderCalls = jellyfin.requests.filter((req) => req === "/Library/VirtualFolders");
    expect(folderCalls).toHaveLength(1);
  });

  test("resolves unlinked series files via filename matching and respects episodes_by_hand extras", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");

    const oldDate = new Date(NOW_MS - 20 * DAY_MS).toISOString();
    const { itemId } = addSeriesWithSeasons(db, library, {
      title: "Harbour",
      providerId: "801",
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2024-01-01",
              files: [{ path: "/media/tv/Harbour/Season 1/Harbour - S01E01.mkv", size: 2_000_000_000 }],
            },
            // Episode 2 is unmonitored and has no row in episode_files, only a media_files row matched by filename.
            { episodeNumber: 2, airDate: "2024-01-08", monitored: false, files: [] },
          ],
        },
      ],
    });
    // Unlinked Episode 2 file (episodes_by_hand = 0) + a trailer explicitly set aside (episodes_by_hand = 1).
    db.prepare(
      `INSERT INTO media_files (item_id, path, relative_path, size, episodes_by_hand, imported_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      itemId,
      "/media/tv/Harbour/Season 1/Harbour - S01E02.mkv",
      "Harbour/Season 1/Harbour - S01E02.mkv",
      3_000_000_000,
      0,
      "2026-01-01T00:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO media_files (item_id, path, relative_path, size, episodes_by_hand, imported_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      itemId,
      "/media/tv/Harbour/Season 1/Harbour - S01E02 - Extra.mkv",
      "Harbour/Season 1/Harbour - S01E02 - Extra.mkv",
      500_000_000,
      1,
      "2026-01-01T00:00:00.000Z",
    );

    // Bob is in the middle of unlinked Episode 2 -> Season 1 MUST be excluded.
    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "h1",
          Type: "Episode",
          Path: "/jf/tv/Harbour/Season 1/Harbour - S01E01.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
        {
          Id: "h2",
          Type: "Episode",
          Path: "/jf/tv/Harbour/Season 1/Harbour - S01E02.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
      ],
      "u-bob": [
        {
          Id: "h2",
          Type: "Episode",
          Path: "/jf/tv/Harbour/Season 1/Harbour - S01E02.mkv",
          UserData: { Played: false, PlaybackPositionTicks: 420_000 },
        },
      ],
    };

    const whileInProgress = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["tv"],
      nowMs: NOW_MS,
    });
    expect(whileInProgress.entries).toEqual([]);

    // Once Bob finishes Episode 2 (and has not started Episode 1? Wait: Bob finishing E01 + E02 finishes the season).
    jellyfin.itemsByUser = {
      "u-alice": jellyfin.itemsByUser["u-alice"] ?? [],
      "u-bob": [
        {
          Id: "h1",
          Type: "Episode",
          Path: "/jf/tv/Harbour/Season 1/Harbour - S01E01.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
        {
          Id: "h2",
          Type: "Episode",
          Path: "/jf/tv/Harbour/Season 1/Harbour - S01E02.mkv",
          UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: oldDate },
        },
      ],
    };

    const afterFinished = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["tv"],
      nowMs: NOW_MS,
    });
    expect(afterFinished.entries).toHaveLength(1);
    expect(afterFinished.entries[0]).toMatchObject({
      kind: "season",
      title: "Harbour",
      episodeCount: 2,
      // Includes both Episode 1 (2 GB) and filename-matched Episode 2 (3 GB), excluding episodes_by_hand extra.
      sizeBytes: 5_000_000_000,
      watchedBy: 2,
    });
  });

  test("returns null lastWatchedAt when wait days is 0 and another watcher or episode has an unknown play date", async () => {
    const { db, library, settings, jellyfin, mediaServers } = boot();
    settings.set(JF_WATCHED.enabled, "true");
    setWatchedAccountIds(settings, "jellyfin", ["u-alice", "u-bob"]);
    settings.set(WATCHED_MIN_AGE_KEY, "0");

    const sixtyDaysAgo = new Date(NOW_MS - 60 * DAY_MS).toISOString();
    addMovieWithFiles(db, library, {
      title: "Mixed Date Movie",
      providerId: "802",
      files: [{ path: "/media/movies/Mixed/m.mkv", size: 4_000_000_000 }],
    });
    addSeriesWithSeasons(db, library, {
      title: "Mixed Date Show",
      providerId: "803",
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            {
              episodeNumber: 1,
              airDate: "2024-01-01",
              files: [{ path: "/media/tv/MixedShow/S01E01.mkv", size: 1_000_000_000 }],
            },
            {
              episodeNumber: 2,
              airDate: "2024-01-08",
              files: [{ path: "/media/tv/MixedShow/S01E02.mkv", size: 1_000_000_000 }],
            },
          ],
        },
      ],
    });

    jellyfin.itemsByUser = {
      "u-alice": [
        {
          Id: "m1",
          Type: "Movie",
          Path: "/jf/movies/Mixed/m.mkv",
          UserData: { Played: true, LastPlayedDate: sixtyDaysAgo },
        },
        {
          Id: "s1",
          Type: "Episode",
          Path: "/jf/tv/MixedShow/S01E01.mkv",
          UserData: { Played: true, LastPlayedDate: sixtyDaysAgo },
        },
        {
          Id: "s2",
          Type: "Episode",
          Path: "/jf/tv/MixedShow/S01E02.mkv",
          UserData: { Played: true },
        },
      ],
      "u-bob": [
        {
          Id: "m1",
          Type: "Movie",
          Path: "/jf/movies/Mixed/m.mkv",
          UserData: { Played: true, LastPlayedDate: "0001-01-01T00:00:00.0000000Z" },
        },
      ],
    };

    const report = await listWatchedTitles({
      db,
      settings,
      mediaServers: mediaServers.list,
      activeModules: ["movies", "tv"],
      nowMs: NOW_MS,
    });

    expect(report.entries).toHaveLength(2);
    expect(report.entries.every((entry) => entry.lastWatchedAt === null)).toBeTrue();
  });
});
