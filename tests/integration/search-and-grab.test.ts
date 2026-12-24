/* eslint-disable import/max-dependencies -- the test composes the tv and movies pages */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import { createIndexerRegistry, type IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { runMigrations } from "../../src/core/migrations";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createSeenReleases, loadConfig } from "../../src/core";
import { createSettingsService } from "../../src/core/settings";
import { moviesRoutes } from "../../src/modules/movies/routes";
import { tvRoutes } from "../../src/modules/tv/routes";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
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

  async function press(
    path: string,
    form: Readonly<Record<string, string>> = {},
  ): Promise<Pressed> {
    const app = path.startsWith("/movies") ? movies : tv;
    const response = await app.handle(
      new Request(`http://localhost${path}`, { method: "POST", body: new URLSearchParams(form) }),
    );
    const cookie = response.headers.get("set-cookie") ?? "";
    const raw = /cevarr_flash=(?<value>[^;]*)/u.exec(cookie)?.groups?.["value"];
    const flash =
      raw === undefined
        ? { type: "", message: "" }
        : (JSON.parse(decodeURIComponent(raw)) as { type: string; message: string });
    return { status: response.status, location: response.headers.get("location"), ...flash };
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
      "Found 3 releases. Nothing was grabbed: no download client is enabled. Add one in Settings → Download clients.",
    );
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
      const manual = actions.indexOf(`href="${base}/search"`);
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
