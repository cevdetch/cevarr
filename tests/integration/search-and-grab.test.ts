/* eslint-disable import/max-dependencies -- the test composes the tv and movies pages */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { runMigrations } from "../../src/core/migrations";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createSeenReleases, loadConfig } from "../../src/core";
import { createSettingsService } from "../../src/core/settings";
import { ALL_MODULES } from "../../src/modules";
import { moviesRoutes } from "../../src/modules/movies/routes";
import { tvRoutes } from "../../src/modules/tv/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { startFakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const client = startFakeClient();
const broken = Bun.serve({ port: 0, fetch: () => new Response("", { status: 500 }) });
const databases: TestDatabase[] = [];

afterEach(() => {
  client.reset();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

afterAll(async () => {
  await client.stop();
  await broken.stop(true);
});

const PAST = "2020-01-05";
const FUTURE = "2099-01-05";

function release(title: string, hash: number): Release {
  return {
    title,
    size: 1_500_000_000,
    seeders: 20,
    leechers: 1,
    peers: 21,
    infohash: null,
    guid: title,
    indexer: "Fake",
    category: null,
    publishDate: PAST,
    link: `magnet:?xt=urn:btih:${String(hash).padStart(40, "0")}`,
  };
}

/** A release for every episode of both seasons of the show. */
const EPISODES = ["S01E01", "S01E02", "S02E01"].map((code, index) =>
  release(`Show.${code}.1080p.WEB-DL.x264-GROUP`, index + 1),
);

interface Options {
  readonly releases?: readonly Release[];
  /** Words asked of the indexers, filled in by the search. */
  readonly indexers?: "fake" | "none" | "broken";
  readonly clientEnabled?: boolean;
  readonly gate?: Promise<boolean>;
}

interface Pressed {
  readonly status: number;
  readonly location: string | null;
  readonly type: string;
  readonly message: string;
}

interface Harness {
  readonly db: ReturnType<typeof createTestDatabase>["db"];
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly releases: ReturnType<typeof createReleasesRepository>;
  readonly words: readonly string[];
  readonly addItem: (module: "tv" | "movies", title: string, monitor?: boolean) => number;
  readonly addShow: (
    airDates: readonly (readonly string[])[],
    monitor?: boolean,
  ) => { id: number; seasons: { id: number; episodes: number[] }[] };
  readonly addFile: (itemId: number, name: string, episodeIds?: readonly number[]) => void;
  readonly press: (path: string, form?: Readonly<Record<string, string>>) => Promise<Pressed>;
  readonly page: (path: string) => Promise<string>;
  readonly grabbedEpisodes: (itemId: number) => readonly (number | null)[];
  readonly addMovie: (title: string) => number;
  readonly searchList: (
    path: string,
    ids: readonly number[],
    view?: Readonly<Record<string, string>>,
  ) => Promise<Pressed>;
  /** Presses "Search selected" on the wanted page. */
  readonly searchSelected: (
    ids: readonly string[],
    back?: string,
    view?: Readonly<Record<string, string>>,
  ) => Promise<Pressed>;
  readonly wantedPage: (path: string) => Promise<string>;
}

function pressed(response: Response): Pressed {
  const cookie = response.headers.get("set-cookie") ?? "";
  const raw = /cevarr_flash=(?<value>[^;]*)/u.exec(cookie)?.groups?.value;
  const flash =
    raw === undefined
      ? { type: "", message: "" }
      : (JSON.parse(decodeURIComponent(raw)) as { type: string; message: string });
  return { status: response.status, location: response.headers.get("location"), ...flash };
}

function boot(options: Options = {}): Harness {
  const database = createTestDatabase("cevarr-search-grab-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "downloads.defaultClient", default: "1" },
    { key: "downloads.delayMinutes", default: "0" },
    { key: "indexers.maxConcurrentSearches", default: "3" },
  ]);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const words: string[] = [];
  const registry = createIndexerRegistry(db, logger, settings);
  const mode = options.indexers ?? "fake";
  if (mode !== "none") {
    registry.add({
      name: "Fake",
      url: `http://localhost:${String(broken.port)}`,
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });
  }
  const indexers: IndexerRegistry =
    mode === "fake"
      ? {
          ...registry,
          enabled: () => registry.enabled(),
          select: (module) => registry.select(module),
          search: async ({ query }): Promise<Release[]> => {
            words.push(query);
            await options.gate;
            return [...(options.releases ?? EPISODES)];
          },
        }
      : registry;
  downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: options.clientEnabled !== false,
  });
  const deps = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
    downloadsService: createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
    }),
    grabDecision: testGrabDecision(db, indexers),
    metadata: createTmdbClient({ db, settings, logger }),
    indexers,
    seenReleases: createSeenReleases(db),
    config: loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } }),
    tvdb: undefined,
  };
  const tv = tvRoutes(deps);
  const movies = moviesRoutes(deps);

  function insert(table: string, row: Record<string, string | number | null>): number {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    return Number(db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  function addItem(module: "tv" | "movies", title: string, monitor = true): number {
    return insert("items", {
      module,
      type: module === "tv" ? "series" : "movie",
      title,
      sort_title: title,
      year: 2020,
      overview: "",
      provider: "tmdb",
      provider_id: `${module}-${title}`,
      folder_path: `/media/${title}`,
      status: "missing",
      monitor: monitor ? 1 : 0,
      created_at: PAST,
      updated_at: PAST,
    });
  }

  /** A series with the given air dates per season. */
  function addShow(
    airDates: readonly (readonly string[])[],
    monitor = true,
  ): ReturnType<Harness["addShow"]> {
    const id = addItem("tv", "Show", monitor);
    insert("series", { item_id: id, network: "", status: "" });
    const seasons = airDates.map((dates, seasonIndex) => {
      const season = insert("seasons", {
        series_id: id,
        season_number: seasonIndex + 1,
        title: `Season ${String(seasonIndex + 1)}`,
        monitored: 1,
      });
      const episodes = dates.map((airDate, index) =>
        insert("episodes", {
          series_id: id,
          season_id: season,
          episode_number: index + 1,
          title: `Episode ${String(index + 1)}`,
          air_date: airDate,
          monitored: 1,
        }),
      );
      return { id: season, episodes };
    });
    return { id, seasons };
  }

  function addFile(itemId: number, name: string, episodeIds: readonly number[] = []): void {
    const id = insert("media_files", {
      item_id: itemId,
      path: `/media/${String(itemId)}/${name}`,
      relative_path: name,
      size: 1_500_000_000,
      quality: "1080p WEB-DL",
      imported_at: PAST,
    });
    for (const episodeId of episodeIds) {
      insert("episode_files", { media_file_id: id, episode_id: episodeId });
    }
  }

  const shell = withShellRoutes(new Elysia(), {
    db,
    logger,
    settings,
    downloadsService: deps.downloadsService,
    metadata: deps.metadata,
    modules: ALL_MODULES.filter(({ id }) => id === "tv" || id === "movies"),
    search: deps,
  });

  function addMovie(title: string): number {
    const id = addItem("movies", title);
    insert("movies", { item_id: id, release_date: PAST, runtime: 100 });
    return id;
  }

  async function press(
    path: string,
    form: Readonly<Record<string, string>> = {},
  ): Promise<Pressed> {
    const app = path.startsWith("/movies") ? movies : tv;
    const response = await app.handle(
      new Request(`http://localhost${path}`, { method: "POST", body: new URLSearchParams(form) }),
    );
    return pressed(response);
  }

  /** Presses "Search selected" on a library list. */
  async function searchList(
    path: string,
    ids: readonly number[],
    view: Readonly<Record<string, string>> = {},
  ): Promise<Pressed> {
    const app = path.startsWith("/movies") ? movies : tv;
    const body = new URLSearchParams([
      ...Object.entries(view),
      ...ids.map((id): [string, string] => ["ids", String(id)]),
    ]);
    const response = await app.handle(
      new Request(`http://localhost${path}`, { method: "POST", body }),
    );
    return pressed(response);
  }

  async function searchSelected(
    ids: readonly string[],
    back = "/wanted",
    view: Readonly<Record<string, string>> = {},
  ): Promise<Pressed> {
    const body = new URLSearchParams([
      ["return", back] as [string, string],
      ...Object.entries(view),
      ...ids.map((id): [string, string] => ["ids", id]),
    ]);
    const response = await shell.handle(
      new Request("http://localhost/wanted/search", { method: "POST", body }),
    );
    return pressed(response);
  }

  async function wantedPage(path: string): Promise<string> {
    const response = await shell.handle(new Request(`http://localhost${path}`));
    return response.text();
  }

  /** The episodes of the downloads recorded, in order. */
  const grabbedEpisodes = (itemId: number): readonly (number | null)[] =>
    downloads
      .listDownloadsByItem(itemId)
      .map((row) => row.episodeId)
      .toSorted((left, right) => (left ?? 0) - (right ?? 0));

  async function page(path: string): Promise<string> {
    const app = path.startsWith("/movies") ? movies : tv;
    const response = await app.handle(new Request(`http://localhost${path}`));
    return response.text();
  }

  return {
    db,
    library,
    releases,
    words,
    addItem,
    addShow,
    addFile,
    press,
    page,
    grabbedEpisodes,
    addMovie,
    searchSelected,
    searchList,
    wantedPage,
  };
}

const TWO_SEASONS = [[PAST, PAST], [PAST]] as const;

describe("search and grab scope", () => {
  test("a series press grabs every wanted episode and returns to the series", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.status).toBe(303);
    expect(result.location).toBe(`/tv/${String(show.id)}`);
    expect(result.type).toBe("success");
    expect(result.message).toStartWith("Found 3 releases. Grabbed 3 releases: ");
    expect(h.grabbedEpisodes(show.id)).toEqual(show.seasons.flatMap((season) => season.episodes));
  });

  test("an episode press never grabs another episode", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    const [first] = show.seasons;
    const episode = first?.episodes[1] ?? 0;
    const result = await h.press(`/tv/${String(show.id)}/auto-search`, {
      episode: String(episode),
    });
    expect(result.location).toBe(
      `/tv/${String(show.id)}?season=${String(first?.id)}#episode-${String(episode)}`,
    );
    expect(result.message).toBe("Found 3 releases. Grabbed Show.S01E02.1080p.WEB-DL.x264-GROUP.");
    expect(h.words).toEqual(["Show S01E02"]);
    expect(h.grabbedEpisodes(show.id)).toEqual([episode]);
  });

  test("a season press never grabs another season, nor a season pack", async () => {
    const pack = release("Show.S01.1080p.WEB-DL.x264-GROUP", 9);
    const h = boot({ releases: [pack, ...EPISODES] });
    const show = h.addShow(TWO_SEASONS);
    const [first] = show.seasons;
    const result = await h.press(`/tv/${String(show.id)}/auto-search`, {
      season: String(first?.id),
    });
    expect(result.location).toBe(
      `/tv/${String(show.id)}?season=${String(first?.id)}#season-${String(first?.id)}`,
    );
    expect(h.grabbedEpisodes(show.id)).toEqual(first?.episodes ?? []);
    expect(result.message).not.toContain(pack.title);
  });

  test("grabs ten releases per press and says that more are ready", async () => {
    const codes = Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, "0"));
    const h = boot({
      releases: codes.map((code, index) => release(`Show.S01E${code}.1080p.WEB-DL`, index + 1)),
    });
    const show = h.addShow([codes.map(() => PAST)]);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(h.grabbedEpisodes(show.id)).toHaveLength(10);
    expect(result.message).toContain("Grabbed 10 releases: ");
    expect(result.message).toContain(" and 7 more.");
    expect(result.message).toContain("2 more are ready. Search and grab again to take them.");
    expect(h.words).toEqual(["Show S01", "Show"]);
  });

  test("searches many episodes of several seasons by title only", async () => {
    const h = boot({ releases: [] });
    const show = h.addShow([
      [PAST, PAST, PAST],
      [PAST, PAST, PAST],
    ]);
    await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(h.words).toEqual(["Show"]);
  });

  test.each([
    ["season", "999999"],
    ["episode", "999999"],
    ["episode", "other"],
    ["season", "1x"],
  ])("answers 404 for a %s that is not part of the series", async (field, value) => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    const other = h.addItem("tv", "Other");
    const id = value === "other" ? "1" : value;
    const result = await h.press(`/tv/${String(value === "other" ? other : show.id)}/auto-search`, {
      [field]: id,
    });
    expect(result.status).toBe(404);
    expect(h.words).toEqual([]);
  });

  test("answers 404 for an item of another library", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    expect(await h.press(`/movies/${String(show.id)}/auto-search`)).toHaveProperty("status", 404);
    const movie = h.addItem("movies", "Film");
    expect(await h.press(`/tv/${String(movie)}/auto-search`)).toHaveProperty("status", 404);
    expect(h.words).toEqual([]);
  });
});

describe("search and grab outcomes", () => {
  test("says why nothing is wanted, without searching", async () => {
    const h = boot();
    const show = h.addShow([[PAST, PAST], [FUTURE]]);
    const [first, second] = show.seasons;
    h.addFile(show.id, "Show.S01E01.mkv", [first?.episodes[0] ?? 0]);
    const path = `/tv/${String(show.id)}/auto-search`;

    const onDisk = await h.press(path, { episode: String(first?.episodes[0]) });
    expect(onDisk.message).toBe("Nothing wanted here: already on disk.");
    const unaired = await h.press(path, { season: String(second?.id) });
    expect(unaired.message).toBe("Nothing wanted here: not aired yet.");
    h.db.run("UPDATE seasons SET monitored = 0");
    const off = await h.press(path);
    expect(off.message).toBe("Nothing wanted here: 1 on disk, 1 not monitored, 1 not aired.");
    h.db.run("UPDATE items SET monitor = 0");
    const series = await h.press(path);
    expect(series.message).toBe("Nothing wanted here: the series is not monitored.");
    expect(series.type).toBe("info");
    expect(h.words).toEqual([]);
  });

  test("names the file that cannot be placed", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    h.addFile(show.id, "<b>extras</b>.mkv");
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.message).toStartWith(
      "Nothing was searched for. <b>extras</b>.mkv names no known episode.",
    );
    const html = await h.page(`/tv/${String(show.id)}`);
    expect(html).not.toContain("<b>extras");
  });

  test("tells that no indexer is enabled", async () => {
    const h = boot({ indexers: "none" });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.type).toBe("error");
    expect(result.message).toBe(
      "No indexer is enabled for TV. Add or enable one in Settings → Indexers.",
    );
  });

  test("names an indexer that failed", async () => {
    const h = boot({ indexers: "broken" });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.type).toBe("error");
    expect(result.message).toBe("Search failed on Fake. Check Settings → Indexers.");
  });

  test("tells that nothing was found", async () => {
    const h = boot({ releases: [] });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.message).toBe("No indexer returned releases.");
  });

  test("gives the most common reason when every release is rejected", async () => {
    const h = boot({
      releases: [release("Show.S01E01.480p.DVDRip", 1), release("Show.S01E02.480p.DVDRip", 2)],
    });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.message).toStartWith(
      "Found 2 releases. All were rejected by the quality profile and title checks. Most common reason: ",
    );
  });

  test("says when no release fits what is wanted here", async () => {
    const h = boot({ releases: [release("Show.S01.1080p.WEB-DL", 1)] });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.message).toBe(
      "Found 1 release. None can be grabbed automatically for what is wanted here. Manual search lists them.",
    );
  });

  test("says what a delay holds back", async () => {
    const h = boot({ releases: [release("Film.2020.1080p.BluRay.x264", 1)] });
    const id = h.addItem("movies", "Film");
    const profile = h.releases.createQualityProfile({
      name: "Delayed",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30],
    });
    h.releases.setItemQualityProfile(id, profile.id);
    const result = await h.press(`/movies/${String(id)}/auto-search`);
    expect(result.type).toBe("info");
    expect(result.message).toBe(
      "Found 1 release. Below-cutoff release available; waiting 30 min for a better one.",
    );
    expect(result.location).toBe(`/movies/${String(id)}`);
  });

  test("tells that no download client is enabled", async () => {
    const h = boot({ clientEnabled: false });
    const show = h.addShow(TWO_SEASONS);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.type).toBe("error");
    expect(result.message).toBe(
      "No download client is enabled, so nothing new can be downloaded. Enable one in Settings → Download clients.",
    );
    expect(h.words).toEqual([]);
  });

  test("tells that the download client could not be reached", async () => {
    client.reachable = false;
    const h = boot();
    const show = h.addShow([[PAST]]);
    const result = await h.press(`/tv/${String(show.id)}/auto-search`);
    expect(result.type).toBe("error");
    expect(result.message).toBe(
      'Found 3 releases. Cevarr could not hand "Show.S01E01.1080p.WEB-DL.x264-GROUP" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.',
    );
  });

  test("a second press while one runs grabs nothing and says so", async () => {
    const gate = Promise.withResolvers<boolean>();
    const h = boot({ gate: gate.promise });
    const show = h.addShow([[PAST]]);
    const path = `/tv/${String(show.id)}/auto-search`;
    const first = h.press(path);
    const second = await h.press(path);
    expect(second.message).toBe(
      "A search for this series is already running. Wait for it to finish.",
    );
    gate.resolve(true);
    expect(await first).toHaveProperty("type", "success");
    expect(h.words).toHaveLength(1);
    expect(h.grabbedEpisodes(show.id)).toHaveLength(1);
    expect(await h.press(path)).toHaveProperty(
      "message",
      "Nothing wanted here: already downloading.",
    );
  });
});

describe("search and grab buttons", () => {
  test("item pages lead with Search and grab, then Manual search", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    const movie = h.addItem("movies", "Film");
    const bases = [`/tv/${String(show.id)}`, `/movies/${String(movie)}`];
    const pages = await Promise.all(bases.map(async (base) => [base, await h.page(base)] as const));
    for (const [base, html] of pages) {
      const actions = html.slice(html.indexOf("detail__actions"));
      const grab = actions.indexOf(`action="${base}/auto-search"`);
      const manual = actions.indexOf(`href="${base}/search?query=`);
      expect(grab).toBeGreaterThan(-1);
      expect(manual).toBeGreaterThan(grab);
      expect(actions.indexOf(`action="${base}/refresh"`)).toBeGreaterThan(manual);
      expect(actions).toContain('class="button button--primary"');
    }
  });

  test("season lines and rows offer it only where something is missing", async () => {
    const h = boot();
    const show = h.addShow([[PAST, PAST], [FUTURE]]);
    const [first, second] = show.seasons;
    h.addFile(show.id, "Show.S01E01.mkv", [first?.episodes[0] ?? 0]);
    const html = await h.page(`/tv/${String(show.id)}`);

    expect(html).toContain('aria-label="Search and grab season 1"');
    expect(html).not.toContain('aria-label="Search and grab season 2"');
    expect(html).toContain('aria-label="Manual search season 2"');
    expect(html).toContain('aria-label="Search and grab S01E02"');
    expect(html).not.toContain('aria-label="Search and grab S01E01"');
    expect(html).not.toContain('aria-label="Search and grab S02E01"');
    expect(html).toContain('aria-label="Manual search S02E01"');
    expect(html).toContain(`name="episode" value="${String(first?.episodes[1])}"`);
    expect(html).toContain(`name="season" value="${String(first?.id)}"`);
    expect(html).not.toContain(`name="season" value="${String(second?.id)}"`);
  });
});

const item = (id: number): string => `item:${String(id)}`;
const episodesOf = (ids: readonly number[]): string[] => ids.map((id) => `episode:${String(id)}`);
const searchRows = (h: Harness, id: number): number =>
  h.db.query("SELECT 1 FROM search_outcomes WHERE item_id = ?").all(id).length;

/** A series searched under three names, so each episode takes three searches. */
function threeNames(h: Harness): { id: number; episodes: number[] } {
  const show = h.addShow([[PAST, PAST, PAST, PAST]]);
  for (const [language, title] of [
    ["tr", "Dizi"],
    ["de", "Reihe"],
  ] as const) {
    h.db
      .query("INSERT INTO item_titles (item_id, language, title) VALUES (?, ?, ?)")
      .run(show.id, language, title);
  }
  const { id } = h.releases.createQualityProfile({
    name: "Three names",
    mediaType: "tv",
    qualities: [{ resolution: "1080p", source: "WEB-DL" }],
    codecPreference: [],
    hdrPreference: [],
    languages: ["tr", "de"],
    cutoff: 0,
  });
  h.releases.setItemQualityProfile(show.id, id);
  return { id: show.id, episodes: show.seasons[0]?.episodes ?? [] };
}

describe("searching the selected wanted rows", () => {
  const FILMS = Array.from({ length: 12 }, (_, index) => `Film ${String(index + 1)}`);
  test("searches the episodes of one series as one press, and nothing else", async () => {
    const h = boot({ releases: [...EPISODES, release("Film.A.2020.1080p.WEB-DL.x264-GROUP", 8)] });
    const show = h.addShow(TWO_SEASONS);
    const film = h.addMovie("Film A");
    const [first, second] = show.seasons;
    const chosen = [first?.episodes[0] ?? 0, second?.episodes[0] ?? 0];

    const result = await h.searchSelected(
      [...episodesOf(chosen), item(film)],
      "/wanted?sort=title",
    );

    expect(result.status).toBe(303);
    expect(result.location).toBe("/wanted?sort=title");
    expect(result.type).toBe("success");
    expect(result.message).toBe(
      "Searched 3 of 3 selected. Grabbed 3 releases: Show.S01E01.1080p.WEB-DL.x264-GROUP, Show.S02E01.1080p.WEB-DL.x264-GROUP, Film.A.2020.1080p.WEB-DL.x264-GROUP.",
    );
    expect(h.words).toHaveLength(3);
    expect(h.grabbedEpisodes(show.id)).toEqual(chosen);
    expect(h.grabbedEpisodes(film)).toEqual([null]);
  });

  test("asks at most ten searches in all and keeps the rest selected", async () => {
    const h = boot({ releases: [] });
    const films = FILMS.map((title) => h.addMovie(title));

    const result = await h.searchSelected(films.map((id) => item(id)));

    expect(h.words).toHaveLength(10);
    expect(result.message).toBe(
      "Searched 10 of 12 selected. Nothing was grabbed. 2 not reached because of the limit of 10 searches and 10 grabs for one press. They are still selected.",
    );
    expect(films.map((id) => searchRows(h, id))).toEqual([
      ...Array.from({ length: 10 }, () => 1),
      0,
      0,
    ]);
    const back = result.location ?? "";
    expect(new URL(back, "http://localhost").searchParams.getAll("selected")).toEqual(
      films.slice(10).map((id) => item(id)),
    );
    const html = await h.wantedPage(back);
    const checked = [...html.matchAll(/<input[^>]*value="(?<key>item:\d+)"[^>]*checked/gu)];
    expect(
      checked
        .map((match) => match.groups?.key)
        .toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual(
      films
        .slice(10)
        .map((id) => item(id))
        .toSorted((left, right) => left.localeCompare(right)),
    );
  });

  test("hands nothing back as selected when all that match were searched for", async () => {
    const h = boot({ releases: [] });
    for (const title of FILMS) h.addMovie(title);

    const listed = await h.searchList("/movies/search-selected", [], {
      match: "all",
      filter: "all",
    });

    expect(h.words).toHaveLength(10);
    expect(listed.message).toBe(
      "Searched 10 of 12 selected. Nothing was grabbed. 2 not reached because of the limit of 10 searches and 10 grabs for one press. Searching all that match again starts from the top of the list.",
    );
    expect(listed.location).toBe("/movies?filter=all");

    const wanted = await h.searchSelected([], "/wanted", { match: "all" });

    expect(wanted.message).toStartWith("Searched 10 of 12 selected. ");
    expect(wanted.message).not.toContain("still selected");
    expect(wanted.location).toBe("/wanted");
  });

  test("records nothing as not found for what the limit cut short", async () => {
    const h = boot({ releases: [] });
    const films = FILMS.slice(0, 8).map((title) => h.addMovie(title));
    const show = h.addShow([[PAST, PAST, PAST, PAST]]);
    const episodes = show.seasons[0]?.episodes ?? [];

    const result = await h.searchSelected([
      ...films.map((id) => item(id)),
      ...episodesOf(episodes),
    ]);

    expect(h.words).toHaveLength(10);
    expect(searchRows(h, show.id)).toBe(0);
    expect(result.message).toStartWith("Searched 10 of 12 selected. ");
    expect(result.message).toContain("2 not reached because of the limit");
    expect(
      new URL(result.location ?? "", "http://localhost").searchParams.getAll("selected"),
    ).toEqual(episodesOf(episodes.slice(2)));
  });

  test("counts the episodes left when one series takes more searches than a press makes", async () => {
    const h = boot({ releases: [] });
    const { episodes } = threeNames(h);

    const result = await h.searchSelected(episodesOf(episodes));

    expect(h.words).toHaveLength(10);
    expect(result.message).toBe(
      "Searched 3 of 4 selected. Nothing was grabbed. 1 not reached because of the limit of 10 searches and 10 grabs for one press. It is still selected.",
    );
    expect(
      new URL(result.location ?? "", "http://localhost").searchParams.getAll("selected"),
    ).toEqual(episodesOf(episodes.slice(3)));
  });

  test("says that a selected series was not searched under every name", async () => {
    const h = boot({ releases: [] });
    const { id } = threeNames(h);

    const result = await h.searchList("/tv/search-selected", [id]);

    expect(result.message).toBe(
      "Searched 1 of 1 selected. Nothing was grabbed. Not every title was searched; Manual search can look further.",
    );
  });

  test("takes at most ten releases in all", async () => {
    const codes = Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, "0"));
    const h = boot({
      releases: codes.map((code) =>
        release(`Show.S01E${code}.1080p.WEB-DL.x264-GROUP`, Number(code)),
      ),
    });
    const show = h.addShow([codes.map(() => PAST)]);
    const film = h.addMovie("Film A");

    const result = await h.searchSelected([
      ...episodesOf(show.seasons[0]?.episodes ?? []),
      item(film),
    ]);

    expect(h.grabbedEpisodes(show.id)).toHaveLength(10);
    expect(h.words.join(",")).not.toContain("Film");
    expect(result.message).toStartWith("Searched 10 of 13 selected. Grabbed 10 releases: ");
    expect(result.message).toContain(" and 7 more. ");
    expect(result.message).toContain("3 not reached because of the limit");
  });

  test("refuses before searching when no download client is enabled", async () => {
    const h = boot({ clientEnabled: false });
    const film = h.addMovie("Film A");

    const result = await h.searchSelected([item(film)]);

    expect(h.words).toEqual([]);
    expect(result.type).toBe("error");
    expect(result.message).toBe(
      "No download client is enabled, so nothing new can be downloaded. Enable one in Settings → Download clients.",
    );
    expect(result.location).toContain("selected=");
  });

  test("stops at a download client that does not answer", async () => {
    client.reachable = false;
    const h = boot({ releases: [release("Film.A.2020.1080p.WEB-DL.x264-GROUP", 8)] });
    const films = ["Film A", "Film B"].map((title) => h.addMovie(title));

    const result = await h.searchSelected(films.map((id) => item(id)));

    expect(h.words).toHaveLength(1);
    expect(result.type).toBe("error");
    expect(result.message).toContain("Searched 1 of 2 selected. Cevarr could not hand");
    expect(result.message).toContain("1 not searched after that and still selected.");
  });

  test("searches nothing without an indexer", async () => {
    const h = boot({ indexers: "none" });
    const film = h.addMovie("Film A");

    const result = await h.searchSelected([item(film)]);

    expect(result.type).toBe("error");
    expect(result.message).toBe(
      "Searched 0 of 1 selected. No indexer is enabled for Movies. Add or enable one in Settings → Indexers.",
    );
    expect(searchRows(h, film)).toBe(0);
  });

  test("tells which indexer failed", async () => {
    const h = boot({ indexers: "broken" });
    const film = h.addMovie("Film A");

    const result = await h.searchSelected([item(film)]);

    expect(result.type).toBe("error");
    expect(result.message).toContain("Search failed on Fake. Check Settings → Indexers.");
  });

  test("skips and counts an item that is already being searched", async () => {
    const gate = Promise.withResolvers<boolean>();
    const h = boot({ gate: gate.promise, releases: [] });
    const busy = h.addMovie("Film A");
    const free = h.addMovie("Film B");
    const single = h.press(`/movies/${String(busy)}/auto-search`);
    const bulk = h.searchSelected([item(busy), item(free)]);
    gate.resolve(true);

    const { message } = await bulk;

    expect(message).toBe(
      "Searched 1 of 2 selected. Nothing was grabbed. 1 skipped: already being searched.",
    );
    await single;
    expect(h.words).toHaveLength(2);
  });

  test("refuses a second press while one runs", async () => {
    const gate = Promise.withResolvers<boolean>();
    const h = boot({ gate: gate.promise, releases: [] });
    const films = FILMS.map((title) => h.addMovie(title));
    const ids = films.map((id) => item(id));
    const first = h.searchSelected(ids.slice(0, 6));
    const second = await h.searchSelected(ids.slice(6));
    gate.resolve(true);
    await first;

    expect(second.message).toBe(
      "A search of selected items is already running. Wait for it to finish.",
    );
    expect(h.words).toHaveLength(6);
  });

  test("ignores ids that are unknown, foreign or no longer wanted", async () => {
    const h = boot({ releases: [] });
    const have = h.addShow([[PAST]]);
    const episode = have.seasons[0]?.episodes[0] ?? 0;
    h.addFile(have.id, "Show.S01E01.mkv", [episode]);

    const result = await h.searchSelected(
      [...episodesOf([episode]), item(have.id), "item:999999", "episode:abc", "<b>"],
      "https://example.com",
    );

    expect(result.location).toBe("/wanted");
    expect(result.message).toBe("Nothing was selected.");
    expect(h.words).toEqual([]);
  });

  test("offers the button beside Unmonitor selected", async () => {
    const h = boot();
    h.addMovie("Film A");

    const html = await h.wantedPage("/wanted");

    expect(html).toMatch(/formaction="\/wanted\/search"[^>]*>\s*Search selected/u);
  });
});

describe("search selected on a library list", () => {
  test("searches what is wanted and reports the rest", async () => {
    const h = boot();
    const wanted = h.addMovie("Wanted");
    const unmonitored = h.addItem("movies", "Unwatched", false);
    const complete = h.addMovie("Complete");
    h.addFile(complete, "Complete.mkv");

    const result = await h.searchList("/movies/search-selected", [wanted, unmonitored, complete]);

    expect(result.status).toBe(303);
    expect(result.location).toBe("/movies");
    expect(result.message).toBe(
      "Searched 1 of 3 selected. Nothing was grabbed. 1 not searched: not monitored. 1 not searched: already on disk.",
    );
    expect(h.words).toHaveLength(1);
  });

  test("grabs the wanted episodes of a selected series", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);

    const result = await h.searchList("/tv/search-selected", [show.id]);

    expect(result.location).toBe("/tv");
    expect(result.type).toBe("success");
    expect(h.grabbedEpisodes(show.id)).toHaveLength(3);
  });

  test("keeps the filter, the query and the page of the list", async () => {
    const h = boot();
    const movie = h.addMovie("Wanted");

    const result = await h.searchList("/movies/search-selected", [movie], {
      filter: "wanted",
      query: "a&b #c",
      offset: "50",
    });

    expect(result.location).toBe("/movies?filter=wanted&query=a%26b+%23c&offset=50");
  });

  test("ignores ids of another library", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);

    const result = await h.searchList("/movies/search-selected", [show.id, 9999]);

    expect(result.message).toBe("Nothing was selected.");
    expect(h.words).toEqual([]);
  });

  test("refuses without a download client and keeps the rows selected", async () => {
    const h = boot({ clientEnabled: false });
    const movie = h.addMovie("Wanted");

    const result = await h.searchList("/movies/search-selected", [movie]);

    expect(result.type).toBe("error");
    expect(result.message).toContain("No download client is enabled");
    expect(result.location).toBe(`/movies?selected=${String(movie)}`);
    expect(h.words).toEqual([]);
  });

  test("offers the button in the bulk bar and checks the rows still selected", async () => {
    const h = boot();
    const movie = h.addMovie("Wanted");
    const other = h.addMovie("Other");

    const html = await h.page(`/movies?filter=all&selected=${String(movie)}`);

    expect(html).toContain('formaction="/movies/search-selected"');
    expect(html).toContain("Search selected");
    expect(html).toContain('<input type="hidden" name="filter" value="all"/>');
    expect(html).toMatch(new RegExp(`value="${String(movie)}" type="checkbox"[^>]*checked`, "u"));
    expect(html).not.toMatch(
      new RegExp(`value="${String(other)}" type="checkbox"[^>]*checked`, "u"),
    );
  });

  test("disables the button and says why without a download client", async () => {
    const h = boot({ clientEnabled: false });
    h.addMovie("Wanted");

    const html = await h.page("/movies");
    const button =
      /<button[^>]*formaction="\/movies\/search-selected"[^>]*>/u.exec(html)?.[0] ?? "";

    expect(button).toContain("disabled");
    expect(button).toContain('aria-describedby="no-client-reason"');
    // The script enables these again once a row is checked.
    expect(button).not.toContain("data-bulk-action");
    expect(html).toContain('id="no-client-reason"');
  });
});

/** A download of an item, failed when it has an error. */
function addDownload(
  { db }: Harness,
  { itemId, title, error = "" }: { itemId: number; title: string; error?: string },
): number {
  const downloads = createDownloadRepository(db);
  const { id } = downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: title,
    clientId: title,
    category: "",
    status: error === "" ? "downloading" : "failed",
    size: 1,
  });
  if (error !== "") {
    downloads.updateDownload(id, { error });
  }
  return id;
}

describe("downloads on the item pages and lists", () => {
  test("shows the item's own downloads, escaped, with a way to the queue", async () => {
    const h = boot();
    const movie = h.addMovie("Mine");
    const other = h.addMovie("Other");
    const id = addDownload(h, { itemId: movie, title: "Mine <script>", error: "<b>no space</b>" });
    addDownload(h, { itemId: other, title: "Someone.Else" });

    const html = await h.page(`/movies/${String(movie)}`);

    expect(html).toContain("Mine &lt;script&gt;");
    expect(html).toContain(`href="/queue#download-${String(id)}"`);
    expect(html).not.toContain("<script>no");
    expect(html).not.toContain("<b>no space</b>");
    expect(html).not.toContain("Someone.Else");
  });

  test("sits under the actions, ahead of the facts, one compact entry each", async () => {
    const h = boot();
    const movie = h.addMovie("Mine");
    addDownload(h, { itemId: movie, title: "Mine.Release", error: "No space left" });

    const html = await h.page(`/movies/${String(movie)}`);

    const block = html.indexOf('class="downloads__item"');
    expect(block).toBeGreaterThan(html.indexOf('class="detail__actions"'));
    expect(block).toBeLessThan(html.indexOf('class="facts"'));
    const state = html.slice(html.indexOf('class="downloads__state"'));
    expect(state.slice(0, state.indexOf("</p>"))).toContain("Show in queue");
    expect(html.indexOf("Show in queue")).toBeLessThan(html.indexOf('class="downloads__reason"'));
  });

  test("leaves the rest of a long series to the queue", async () => {
    const h = boot();
    const show = h.addShow(TWO_SEASONS);
    for (let index = 0; index < 7; index += 1) {
      addDownload(h, { itemId: show.id, title: `Show.${String(index)}` });
    }

    const html = await h.page(`/tv/${String(show.id)}`);

    expect(html.match(/class="downloads__item"/gu)).toHaveLength(5);
    expect(html).toContain("Show all in queue");
  });

  test("marks only the listed item whose download failed", async () => {
    const h = boot();
    const movie = h.addMovie("Mine <b>");
    const other = h.addMovie("Other");
    addDownload(h, { itemId: movie, title: "Mine.Release", error: "No space left" });
    addDownload(h, { itemId: other, title: "Other.Release" });

    const html = await h.page("/movies");

    expect(html.match(/class="table__failed"/gu)).toHaveLength(1);
    expect(html).toContain('aria-label="Download failed: Mine &lt;b&gt;"');
  });
});
