/* eslint-disable import/max-dependencies -- the pages run over the real services */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  type LibraryModule,
  libraryFor,
  type Release,
  runMigrations,
} from "../../src/core";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createTvService } from "../../src/modules/tv/service";
import { historyDetails } from "../../src/ui/history-details";
import { itemPages } from "../../src/ui/item-pages";
import { seriesSearchScope } from "../../src/modules/tv/search-scope";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { startFakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";
import { seedAlbum } from "../fixtures/music";

const databases: TestDatabase[] = [];
const client = startFakeClient();

afterEach(() => {
  client.reset();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

afterAll(async () => {
  await client.stop();
});

const HASH = "abcdef0123456789abcdef0123456789abcdef01";
const LINK = `magnet:?xt=urn:btih:${HASH}`;

function release(title: string, link: string | null = LINK): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: title,
    indexer: "Only",
    category: null,
    publishDate: null,
    link,
  };
}

interface Harness {
  readonly db: TestDatabase["db"];
  readonly releases: ReturnType<typeof createReleasesRepository>;
  readonly grabDecision: ReturnType<typeof testGrabDecision>;
  readonly add: (title: string) => number;
  readonly block: (releaseTitle: string) => void;
  readonly get: (address: string) => Promise<string>;
  /** The words the indexers were asked for. */
  readonly asked: string[];
  readonly failIndexers: () => void;
  readonly post: (address: string, fields: Record<string, string>) => Promise<Response>;
  /** The history data of the grabs made. */
  readonly grabbed: () => readonly Record<string, unknown>[];
}

function boot(module: LibraryModule, feed: readonly Release[] = []): Harness {
  const database = createTestDatabase("cevarr-grab-anyway-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const grabDecision = testGrabDecision(db);
  downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const asked: string[] = [];
  const outage = { failing: false };
  const context: Parameters<typeof itemPages>[0] = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    grabDecision,
    indexers: {
      ...createIndexerRegistry(db, logger, settings),
      search: async ({ query }) => {
        await Promise.resolve();
        asked.push(query);
        if (outage.failing) {
          throw new Error("timed out");
        }
        return [...feed];
      },
    },
    downloadsService: createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
      importPipeline: createImportPipeline({ db, downloads, library, settings }),
    }),
  };
  const tv = createTvService({
    ...context,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
    metadata: createTmdbClient({ db, settings, logger }),
    tvdb: undefined,
  });
  const scope =
    module === "tv"
      ? seriesSearchScope(library, (itemId) => tv.getSeriesDetail(itemId, "2026-06-15"))
      : undefined;
  const app = itemPages(context, module, { scope });
  const { itemType } = libraryFor(module);

  return {
    db,
    releases,
    grabDecision,
    block: (releaseTitle): void => {
      releases.addToBlocklist({ itemId: null, releaseTitle, indexerId: null, reason: "" });
    },
    asked,
    failIndexers: (): void => {
      outage.failing = true;
    },
    add: (title) =>
      library.upsertItem({
        module,
        type: itemType,
        title,
        sortTitle: title,
        year: 2020,
        overview: "",
        posterPath: "",
        provider: "test",
        providerId: title,
        monitor: true,
        rootFolderId: null,
        folderPath: "",
      }).id,
    get: async (address): Promise<string> => {
      const response = await app.handle(new Request(`http://localhost${address}`));
      const html = await response.text();
      return html;
    },
    post: async (address, fields): Promise<Response> => {
      const response = await app.handle(
        new Request(`http://localhost${address}`, {
          method: "POST",
          body: new URLSearchParams(fields),
        }),
      );
      return response;
    },
    grabbed: () =>
      db
        .query<{ data: string }, []>("SELECT data FROM history WHERE event_type = 'grab'")
        .all()
        .map((row) => JSON.parse(row.data) as Record<string, unknown>),
  };
}

/** The table row of a release on the search page. */
function rowOf(html: string, title: string): string {
  const row = html.split("<tr").find((part) => part.includes(`data-title="${title}"`)) ?? "";
  return row.split("</tr>")[0] ?? "";
}

/** A series with two episodes in season 1 and one in season 2. */
function addSeries(harness: Harness): {
  readonly itemId: number;
  readonly season: number;
  readonly episode: number;
} {
  const { db, add } = harness;
  const itemId = add("Show");
  const insert = (sql: string, values: (string | number)[]): number =>
    Number(db.query(sql).run(...values).lastInsertRowid);
  insert("INSERT INTO series (item_id, network, status) VALUES (?, '', '')", [itemId]);
  const season = (number: number): number =>
    insert(
      "INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, ?, 'S', 1)",
      [itemId, number],
    );
  const episode = (seasonId: number, number: number): number =>
    insert(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date, monitored) VALUES (?, ?, ?, 'E', '2020-01-01', 1)",
      [itemId, seasonId, number],
    );
  const first = season(1);
  const second = season(2);
  const pilot = episode(first, 1);
  episode(first, 2);
  episode(second, 1);
  return { itemId, season: first, episode: pilot };
}

/** A file on disk that holds one episode. */
function addEpisodeFile(harness: Harness, itemId: number, episodeId: number): void {
  const file = harness.db
    .query(
      "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, '/a', 'a', '1080p WEB-DL', '')",
    )
    .run(itemId);
  harness.db
    .query("INSERT INTO episode_files (media_file_id, episode_id) VALUES (?, ?)")
    .run(Number(file.lastInsertRowid), episodeId);
}

describe("grab anyway on the search page", () => {
  test("says there is no download client and offers no grab", async () => {
    const harness = boot("movies", [release("One.2020"), release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");
    const address = `/movies/${String(itemId)}/search?query=one`;
    const notice = "No download client is enabled, so nothing new can be downloaded.";

    expect(await harness.get(address)).not.toContain(notice);
    harness.db.query("UPDATE download_clients SET enabled = 0").run();
    const disabled = await harness.get(address);
    harness.db.query("DELETE FROM download_clients").run();
    const none = await harness.get(address);

    for (const html of [disabled, none]) {
      expect(html).toContain(notice);
      expect(html).toContain('href="/settings?section=download-clients"');
      expect(html.split(notice)).toHaveLength(2);
      expect(html.indexOf(notice)).toBeLessThan(html.indexOf("<table"));
      expect(html).not.toContain('action="/movies/grab"');
      expect(html).not.toContain('action="/movies/grab/anyway"');
    }
  });

  test("shows the grabs it cannot make as disabled, with the reason", async () => {
    const harness = boot("movies", [
      release("One.2020"),
      release("One.2020.1080p.WEB-DL"),
      release("Two.2020"),
    ]);
    const itemId = harness.add("One");
    harness.db.query("UPDATE download_clients SET enabled = 0").run();

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const refused = await harness.post("/movies/grab", {
      itemId: String(itemId),
      title: "One.2020.1080p.WEB-DL",
      link: LINK,
    });

    const disabled = /<button[^>]*disabled[^>]*aria-describedby="no-client-reason"[^>]*>/su;
    expect(rowOf(html, "One.2020.1080p.WEB-DL")).toMatch(disabled);
    expect(rowOf(html, "One.2020.1080p.WEB-DL")).toContain("Grab");
    expect(rowOf(html, "One.2020")).toContain("Grab anyway");
    expect(rowOf(html, "Two.2020")).not.toContain("<button");
    expect(html.match(/id="no-client-reason"/gu)).toHaveLength(1);
    expect(html).toContain("3 releases");
    expect(refused.status).not.toBe(303);
    expect(harness.grabbed()).toEqual([]);
  });

  test("says it above an empty result too", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    harness.db.query("UPDATE download_clients SET enabled = 0").run();

    const html = await harness.get(`/movies/${String(itemId)}/search`);

    expect(html).toContain("No download client is enabled, so nothing new can be downloaded.");
    expect(html).not.toContain('id="no-client-reason"');
  });

  test("is offered only where the profile is the reason", async () => {
    const feed = [
      release("One.2020.1080p.WEB-DL"),
      release("One.2020"),
      release("Two.2020"),
      release("One.2020.NOLINK", null),
      release("One.2020.BLOCKED"),
    ];
    const harness = boot("movies", feed);
    const itemId = harness.add("One");
    harness.block("One.2020.BLOCKED");

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);

    expect(rowOf(html, "One.2020")).toContain('action="/movies/grab/anyway"');
    expect(rowOf(html, "One.2020")).toContain("No recognizable quality");
    expect(rowOf(html, "One.2020")).toContain("button--ghost");
    for (const title of ["Two.2020", "One.2020.NOLINK", "One.2020.BLOCKED"]) {
      expect(rowOf(html, title)).not.toContain("<form");
    }
    expect(rowOf(html, "One.2020.BLOCKED")).toContain("Blocked releases");
    expect(rowOf(html, "One.2020.1080p.WEB-DL")).toContain('action="/movies/grab"');
    expect(rowOf(html, "One.2020.1080p.WEB-DL")).not.toContain("/grab/anyway");
  });

  test("offers no grab for another title, whatever its quality", async () => {
    const title = 'Two."<b>.2020.1080p.WEB-DL';
    const harness = boot("movies", [release(title)]);
    const itemId = harness.add("One");

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const statuses = await Promise.all(
      ["/movies/grab/anyway", "/movies/grab"].map(async (address) => {
        const response = await harness.post(address, {
          itemId: String(itemId),
          title,
          link: LINK,
          override: "1",
        });
        return response.status;
      }),
    );

    expect(html).toContain("Another title");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain('action="/movies/grab"');
    expect(html).not.toContain('action="/movies/grab/anyway"');
    expect(statuses).toEqual([409, 409]);
    expect(harness.grabbed()).toEqual([]);
  });

  test("says so for a release already in the queue", async () => {
    const harness = boot("movies", [release("One.2020")]);
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: "One.2020", link: LINK };
    await harness.post("/movies/grab", { ...fields, override: "1" });

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const confirm = await harness.post("/movies/grab/anyway", fields);
    const twice = await harness.post("/movies/grab", { ...fields, override: "1" });

    expect(rowOf(html, "One.2020")).toContain("Already grabbed");
    expect(rowOf(html, "One.2020")).not.toContain("<form");
    expect([confirm.status, twice.status]).toEqual([409, 409]);
    expect(harness.grabbed()).toHaveLength(1);
  });

  test("keeps to the season or episode searched for", async () => {
    const feed = [
      release("Show.S01E01"),
      release("Show.S01E02"),
      release("Show.S02E01"),
      release("Show.S01"),
      release("Show Season 2"),
      release("Other.S01E01"),
    ];
    const harness = boot("tv", feed);
    const { itemId, season, episode } = addSeries(harness);
    const offered = async (query: string): Promise<string[]> => {
      const html = await harness.get(`/tv/${String(itemId)}/search?query=show${query}`);
      return feed
        .map((entry) => entry.title)
        .filter((title) => rowOf(html, title).includes("/tv/grab/anyway"));
    };

    expect(await offered("")).toEqual([
      "Show.S01E01",
      "Show.S01E02",
      "Show.S02E01",
      "Show.S01",
      "Show Season 2",
    ]);
    expect(await offered(`&season=${String(season)}`)).toEqual([
      "Show.S01E01",
      "Show.S01E02",
      "Show.S01",
    ]);
    expect(await offered(`&episode=${String(episode)}`)).toEqual(["Show.S01E01", "Show.S01"]);

    const refused = await harness.post("/tv/grab", {
      itemId: String(itemId),
      episode: String(episode),
      title: "Show.S01E02",
      link: LINK,
      override: "1",
    });
    expect(refused.status).toBe(409);
    expect(harness.grabbed()).toEqual([]);
  });

  test("tells an album from another one", async () => {
    const harness = boot("music", [
      release("Depeche Mode - Violator (1990)"),
      release("Depeche Mode - Ultra (1997)"),
    ]);
    const itemId = seedAlbum(harness.db, "Violator");

    const html = await harness.get(`/music/${String(itemId)}/search?query=violator`);
    const other = await harness.post("/music/grab", {
      itemId: String(itemId),
      title: "Depeche Mode - Ultra (1997)",
      link: LINK,
      override: "1",
    });

    expect(rowOf(html, "Depeche Mode - Violator (1990)")).toContain("/music/grab/anyway");
    expect(rowOf(html, "Depeche Mode - Ultra (1997)")).not.toContain("<form");
    expect(other.status).toBe(409);
    expect(harness.grabbed()).toEqual([]);
  });
});

describe("arriving on manual search", () => {
  test("only an address with words searches", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");

    const bare = await harness.get(`/movies/${String(itemId)}/search`);
    await harness.get(`/movies/${String(itemId)}/search?query=+`);

    expect(harness.asked).toEqual([]);
    expect(bare).toContain("No search yet");

    const arrived = await harness.get(`/movies/${String(itemId)}/search?query=One+2020`);

    expect(harness.asked).toEqual(["One 2020"]);
    expect(arrived).toContain('data-title="One.2020.1080p.WEB-DL"');
  });

  test("still shows the form and the error when the indexers fail", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    harness.failIndexers();

    const html = await harness.get(`/movies/${String(itemId)}/search?query=One+2020`);

    expect(html).toContain('id="search-query-error"');
    expect(html).toContain("Search failed. Check your indexers in Settings → Indexers");
    expect(html).toMatch(/<input[^>]*name="query"[^>]*value="One 2020"/su);
  });

  test("the way back from a refused grab searches again", async () => {
    const harness = boot("movies");
    const itemId = harness.add('One & "Two"');
    const fields = { itemId: String(itemId), title: "Other.Film.1999", link: LINK };

    const refused = await harness.post("/movies/grab", fields);
    const searched = await harness.post("/movies/grab", { ...fields, query: "own words" });

    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(
      `href="/movies/${String(itemId)}/search?query=One+%26+%22Two%22+2020"`,
    );
    expect(await searched.text()).toContain(
      `href="/movies/${String(itemId)}/search?query=own+words"`,
    );
    expect(harness.asked).toEqual([]);
  });
});

describe("above the results", () => {
  test("the profile and filters are folded into one closed disclosure", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const bare = await harness.get(`/movies/${String(itemId)}/search`);

    const fold =
      /<details[^>]*data-release-options[^>]*>.*?data-release-count/su.exec(html)?.[0] ?? "";
    expect(fold).not.toMatch(/<details[^>]*\sopen/u);
    expect(fold).toContain("quality profile");
    expect(fold).toContain("data-release-text");
    expect(fold).toContain("data-release-hide-rejected");
    expect(fold.indexOf("data-release-active")).toBeLessThan(fold.indexOf("</summary>"));
    expect(html).toContain("1 release");
    expect(bare).toContain("data-release-options");
    expect(bare).not.toContain("data-release-text");
  });
});

describe("a release that may be another title", () => {
  const unsure = "One.More.Chance.1080p.WEB-DL";
  const other = "Two.2020.1080p.WEB-DL";

  test("is offered to grab anyway, through the confirmation", async () => {
    const harness = boot("movies", [release(unsure), release(other)]);
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: unsure, link: LINK };

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const direct = await harness.post("/movies/grab", fields);
    const confirm = await harness.post("/movies/grab/anyway", fields);
    const page = await confirm.text();

    expect(rowOf(html, unsure)).toContain("May be another title");
    expect(rowOf(html, unsure)).toContain("/movies/grab/anyway");
    expect(rowOf(html, other)).not.toContain("<form");
    expect(direct.status).toBe(409);
    expect(confirm.status).toBe(200);
    expect(page).toContain("Rejected: May be another title");
    expect(harness.grabbed()).toEqual([]);

    await harness.post("/movies/grab", { ...fields, override: "1" });

    expect(harness.grabbed()).toHaveLength(1);
  });

  test("names the profile's reason as well", async () => {
    const camera = "One.More.Chance.HDCAM.x264-GRP";
    const harness = boot("movies", [release(camera)]);
    const itemId = harness.add("One");

    const confirm = await harness.post("/movies/grab/anyway", {
      itemId: String(itemId),
      title: camera,
      link: LINK,
    });

    expect(await confirm.text()).toMatch(/Rejected: May be another title; [A-Z][^<]+/u);
  });

  test("leaves another title refused whatever is sent", async () => {
    const harness = boot("movies", [release(other)]);
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: other, link: LINK };

    const confirm = await harness.post("/movies/grab/anyway", fields);
    const forced = await harness.post("/movies/grab", { ...fields, override: "1" });

    expect([confirm.status, forced.status]).toEqual([409, 409]);
    expect(harness.grabbed()).toEqual([]);
  });
});

describe("confirming a grab against the profile", () => {
  test("names the release and the reason, and leads back with scope and words", async () => {
    const harness = boot("tv");
    const { itemId, season, episode } = addSeries(harness);
    addEpisodeFile(harness, itemId, episode);
    const title = 'Show.S01E01."<b>"';

    const response = await harness.post("/tv/grab/anyway", {
      itemId: String(itemId),
      season: String(season),
      query: 'show "s01" & more',
      title,
      link: 'magnet:?a="><script>',
      reason: "Forged reason",
    });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Show.S01E01.&quot;&lt;b&gt;&quot;");
    expect(html).toContain("No recognizable quality");
    expect(html).not.toContain("Forged reason");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain('name="override" value="1"');
    expect(html).toContain("replaces and deletes an episode file");
    expect(html).toContain(
      `href="/tv/${String(itemId)}/search?season=${String(season)}&amp;query=show+%22s01%22+%26+more"`,
    );
    expect(harness.grabbed()).toEqual([]);
  });

  test("warns that a film on disk is replaced, only when there is one", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: "One.2020", link: LINK };
    const without = await harness.post("/movies/grab/anyway", fields);
    harness.db
      .query(
        "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, '/a', 'a', '1080p WEB-DL', '')",
      )
      .run(itemId);
    const withFile = await harness.post("/movies/grab/anyway", fields);

    expect(await without.text()).not.toContain("replaces");
    expect(await withFile.text()).toContain("even if that file is better");
  });

  test("warns about a series file only for the season or episode that has one", async () => {
    const harness = boot("tv");
    const { itemId, season, episode } = addSeries(harness);
    const later = harness.db
      .query<{ id: number; season_id: number }, []>(
        "SELECT id, season_id FROM episodes ORDER BY id DESC LIMIT 1",
      )
      .get();
    const warned = async (scope: Record<string, number>, title: string): Promise<boolean> => {
      const field = Object.entries(scope).map(([name, id]) => [name, String(id)]);
      const response = await harness.post("/tv/grab/anyway", {
        itemId: String(itemId),
        ...(Object.fromEntries(field) as Record<string, string>),
        title,
        link: LINK,
      });
      const html = await response.text();
      return html.includes("replaces and deletes an episode file");
    };
    addEpisodeFile(harness, itemId, episode);

    expect(await warned({ episode }, "Show.S01E01")).toBeTrue();
    expect(await warned({ season }, "Show.S01")).toBeTrue();
    expect(await warned({ episode: later?.id ?? 0 }, "Show.S02E01")).toBeFalse();
    expect(await warned({ season: later?.season_id ?? 0 }, "Show Season 2")).toBeFalse();
  });

  test("shows the grab as the main action and going back as the quiet one", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");

    const response = await harness.post("/movies/grab/anyway", {
      itemId: String(itemId),
      title: "One.2020",
      link: LINK,
    });
    const html = await response.text();

    expect(html).toContain('class="button button--ghost">Back to results</a>');
    expect(html).toContain('class="button button--primary">Grab anyway</button>');
  });

  test("turns down what cannot be overridden", async () => {
    const harness = boot("movies");
    const itemId = String(harness.add("One"));
    harness.block("One.2020.BLOCKED");
    const statuses = await Promise.all(
      ["Two.2020", "One.2020.BLOCKED"].flatMap((title) =>
        ["/movies/grab/anyway", "/movies/grab"].map(async (address) => {
          const response = await harness.post(address, {
            itemId,
            title,
            link: LINK,
            override: "1",
          });
          return response.status;
        }),
      ),
    );

    expect(statuses).toEqual([409, 409, 409, 409]);
    expect(harness.grabbed()).toEqual([]);
  });

  test("the plain grab still refuses a rejected release", async () => {
    const harness = boot("movies");
    const itemId = String(harness.add("One"));

    const response = await harness.post("/movies/grab", { itemId, title: "One.2020", link: LINK });

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("No recognizable quality");
    expect(client.added).toEqual([]);
    expect(harness.grabbed()).toEqual([]);
  });

  test("with the override grabs, records the reason and keeps the scope", async () => {
    const harness = boot("tv");
    const { itemId, season } = addSeries(harness);

    const response = await harness.post("/tv/grab", {
      itemId: String(itemId),
      season: String(season),
      query: "show s01",
      title: "Show.S01",
      link: LINK,
      override: "1",
    });

    expect(response.headers.get("location")).toBe(
      `/tv/${String(itemId)}/search?season=${String(season)}&query=show+s01`,
    );
    const [data = {}] = harness.grabbed();
    expect(data["against"]).toBe("No recognizable quality");
    expect(historyDetails({ eventType: "grab", data }, "Show")).toBe(
      "Grabbed by download client “Show.S01” against the profile: No recognizable quality",
    );
  });

  test("an accepted release is grabbed as before", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    const title = "One.2020.1080p.WEB-DL";

    const response = await harness.post("/movies/grab", {
      itemId: String(itemId),
      title,
      link: LINK,
      override: "1",
    });

    expect(response.headers.get("location")).toBe(`/movies/${String(itemId)}/search`);
    expect(harness.grabbed()).toHaveLength(1);
    expect(harness.grabbed()[0]).not.toHaveProperty("against");
  });

  test("automatic grabs still leave rejected releases", () => {
    const harness = boot("movies");
    harness.add("One");

    expect(harness.grabDecision.plan("movies", [release("One.2020")]).grabs).toEqual([]);
  });
});

/** The choice to replace a better file, per download. */
function chosen({ db }: Harness): number[] {
  return db
    .query<{ replace_better: number }, []>("SELECT replace_better FROM downloads")
    .all()
    .map((row) => row.replace_better);
}

describe("grabbing a release that is worse than the file on disk", () => {
  const folders: string[] = [];
  const title = "One.2020.1080p.WEB-DL";
  const name = 'One "<b>" (2020).mkv';

  afterEach(() => {
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  function filmOnDisk(): { harness: Harness; itemId: number } {
    const harness = boot("movies", [release(title)]);
    const itemId = harness.add("One");
    const folder = mkdtempSync(path.join(tmpdir(), "cevarr-on-disk-"));
    folders.push(folder);
    const filePath = path.join(folder, "one.mkv");
    writeFileSync(filePath, "film");
    harness.db
      .query(
        "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, ?, ?, '1080p BluRay', '')",
      )
      .run(itemId, filePath, name);
    return { harness, itemId };
  }

  test("offers it only as grab anyway and names the file", async () => {
    const { harness, itemId } = filmOnDisk();

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);

    const row = rowOf(html, title);
    expect(row).toContain('action="/movies/grab/anyway"');
    expect(row).toContain("Grab anyway");
    expect(row).toContain("Worse than the file on disk");
    expect(row).not.toContain('action="/movies/grab"');
    expect(html).not.toContain("<b>");
  });

  test("asks first, then keeps the choice with the download", async () => {
    const { harness, itemId } = filmOnDisk();
    const fields = { itemId: String(itemId), title, link: LINK };

    const asked = await harness.post("/movies/grab", fields);
    const html = await asked.text();

    expect(asked.status).toBe(200);
    expect(html).toContain("Worse than the file on disk");
    expect(html).toContain('name="override" value="1"');
    expect(html).not.toContain("Rejected:");
    expect(html).not.toContain("<b>");
    expect(harness.grabbed()).toEqual([]);

    await harness.post("/movies/grab", { ...fields, override: "1" });

    expect(chosen(harness)).toEqual([1]);
  });

  test("says nothing about the file of another item", async () => {
    const { harness } = filmOnDisk();
    const other = harness.add("Two");

    await harness.post("/movies/grab", {
      itemId: String(other),
      title: "Two.2020.1080p.WEB-DL",
      link: LINK,
    });

    expect(harness.grabbed()).toHaveLength(1);
    expect(chosen(harness)).toEqual([0]);
  });

  test("a grab with nothing on disk carries no choice", async () => {
    const harness = boot("movies", [release(title)]);
    const itemId = harness.add("One");

    await harness.post("/movies/grab", { itemId: String(itemId), title, link: LINK });

    expect(chosen(harness)).toEqual([0]);
  });
});
