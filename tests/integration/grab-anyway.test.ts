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
  libraryFor,
  runMigrations,
} from "../../src/core";
import type { LibraryModule, Release } from "../../src/core";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createTvService } from "../../src/modules/tv/service";
import { historyDetails } from "../../src/ui/history-details";
import { itemPages } from "../../src/ui/item-pages";
import { seriesSearchScope } from "../../src/modules/tv/search-scope";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { breadcrumbs } from "../fixtures/breadcrumbs";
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
    module === "tv" ? seriesSearchScope(library, (itemId) => tv.getSeriesDetail(itemId, "2026-06-15")) : undefined;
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

/** The labelled facts of a question page. */
function factsOf(html: string): Record<string, string> {
  return Object.fromEntries(
    [
      ...html.matchAll(
        /class="facts__label">(?<label>[^<]+)<\/span><span class="facts__value">(?<value>.*?)<\/span>(?=<span class="facts__label"|<\/div>)/gsu,
      ),
    ].map((match) => [match.groups?.label ?? "", match.groups?.value ?? ""]),
  );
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
    insert("INSERT INTO seasons (series_id, season_number, title, monitored) VALUES (?, ?, 'S', 1)", [itemId, number]);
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
      // The link says where to go, so the sentence does not.
      expect(html).not.toContain("one in Settings");
      expect(html.split(notice)).toHaveLength(2);
      expect(html.indexOf(notice)).toBeLessThan(html.indexOf("<table"));
      expect(html).not.toContain('action="/movies/grab"');
      expect(html).not.toContain('action="/movies/grab/anyway"');
    }
  });

  test("shows the grabs it cannot make as disabled, with the reason", async () => {
    const harness = boot("movies", [release("One.2020"), release("One.2020.1080p.WEB-DL"), release("Two.2020")]);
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
    expect(refused.headers.get("set-cookie")).toContain("error");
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
    expect([confirm.status, twice.status]).toEqual([303, 303]);
    for (const response of [confirm, twice]) {
      expect(decodeURIComponent(response.headers.get("set-cookie") ?? "")).toContain("is already in the queue");
    }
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
      return feed.map((entry) => entry.title).filter((title) => rowOf(html, title).includes("/tv/grab/anyway"));
    };

    expect(await offered("")).toEqual(["Show.S01E01", "Show.S01E02", "Show.S02E01", "Show.S01", "Show Season 2"]);
    expect(await offered(`&season=${String(season)}`)).toEqual(["Show.S01E01", "Show.S01E02", "Show.S01"]);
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
    const harness = boot("music", [release("Depeche Mode - Violator (1990)"), release("Depeche Mode - Ultra (1997)")]);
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
    expect(await refused.text()).toContain(`href="/movies/${String(itemId)}/search?query=One+%26+%22Two%22+2020"`);
    expect(await searched.text()).toContain(`href="/movies/${String(itemId)}/search?query=own+words"`);
    expect(harness.asked).toEqual([]);
  });
});

describe("above the results", () => {
  test("the profile and filters are folded into one closed disclosure", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const bare = await harness.get(`/movies/${String(itemId)}/search`);

    const fold = /<details[^>]*data-release-options[^>]*>.*?data-release-count/su.exec(html)?.[0] ?? "";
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

describe("a grab that fails", () => {
  test("goes back to the search with the words filled in, and searches nothing", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const response = await harness.post("/movies/grab", {
      itemId: String(itemId),
      title: "One.2020.1080p.WEB-DL",
      link: LINK,
      query: 'one "<2020>"',
    });
    const location = response.headers.get("location") ?? "";
    const flash = decodeURIComponent(response.headers.get("set-cookie") ?? "");
    const html = await harness.get(location);

    expect(response.status).toBe(303);
    expect(location).toBe(`/movies/${String(itemId)}/search?words=one+%22%3C2020%3E%22`);
    expect(flash).toContain("One.2020.1080p.WEB-DL");
    expect(flash).toContain("Press Search indexers to see the results again.");
    expect(html).toContain('value="one &quot;&lt;2020&gt;&quot;"');
    expect(harness.asked).toEqual([]);
  });
});

/** The fields a form on the page submits, as the browser reads them. */
function fieldsOf(html: string, action: string): Record<string, string> {
  const form = html.split(`action="${action}"`)[1]?.split("</form>")[0] ?? "";
  return Object.fromEntries(
    [...form.matchAll(/<input[^>]*>/gu)].map(([input]) => {
      const read = (name: string): string =>
        (new RegExp(`${name}="(?<value>[^"]*)"`, "u").exec(input)?.groups?.value ?? "")
          .replaceAll("&quot;", '"')
          .replaceAll("&#39;", "'")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&");
      return [read("name"), read("value")];
    }),
  );
}

describe("the Grab form of a result", () => {
  test("sends the words searched for, so a failed grab returns with them", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");
    const words = 'one "<2020>" & more';
    const page = await harness.get(`/movies/${String(itemId)}/search?query=${encodeURIComponent(words)}`);
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const response = await harness.post("/movies/grab", fieldsOf(page, "/movies/grab"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/movies/${String(itemId)}/search?${new URLSearchParams({ results: words }).toString()}#failed-release`,
    );
  });
});

describe("the results after a grab that did not happen", () => {
  const TITLE = "One.2020.1080p.WEB-DL";
  const WORDS = "one";

  async function searched(): Promise<{
    harness: Harness;
    base: string;
    fields: Record<string, string>;
  }> {
    const harness = boot("movies", [release(TITLE), release("One.2020.720p.WEB-DL", "magnet:?b")]);
    const base = `/movies/${String(harness.add("One"))}`;
    const page = await harness.get(`${base}/search?query=${WORDS}`);
    return { harness, base, fields: fieldsOf(page, "/movies/grab") };
  }

  test("are shown again without asking the indexers, with the release marked", async () => {
    const { harness, base, fields } = await searched();
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const response = await harness.post("/movies/grab", { ...fields, title: TITLE, link: LINK });
    const location = response.headers.get("location") ?? "";
    const cookie = decodeURIComponent(response.headers.get("set-cookie") ?? "");
    const html = await harness.get(location.split("#")[0] ?? "");

    expect(location).toBe(`${base}/search?results=${WORDS}#failed-release`);
    expect(cookie).not.toContain("Press Search indexers");
    expect(harness.asked).toEqual([WORDS]);
    expect(rowOf(html, TITLE)).toContain("Grab failed");
    expect(rowOf(html, "One.2020.720p.WEB-DL")).not.toContain("Grab failed");
    expect(html.match(/id="failed-release"/gu)).toHaveLength(1);
    expect(html).toMatch(/Results from \d{2}:\d{2}/u);
    expect(html).toContain(`value="${WORDS}"`);
  });

  test("a search the user starts asks the indexers again", async () => {
    const { harness, base } = await searched();

    const html = await harness.get(`${base}/search?query=${WORDS}`);

    expect(harness.asked).toEqual([WORDS, WORDS]);
    expect(html).not.toContain("Results from");
    expect(html).not.toContain("Grab failed");
  });

  test("are shown again after Grab anyway, without asking the indexers", async () => {
    const { harness, base, fields } = await searched();

    const response = await harness.post("/movies/grab", {
      ...fields,
      title: "One.2020",
      link: LINK,
      override: "1",
    });
    const location = response.headers.get("location") ?? "";
    await harness.get(location);

    expect(harness.grabbed()).toHaveLength(1);
    expect(location).toBe(`${base}/search?results=${WORDS}`);
    expect(harness.asked).toEqual([WORDS]);
  });

  test("are shown again after a grab, with the release marked and a way to the queue", async () => {
    const { harness, base, fields } = await searched();

    const response = await harness.post("/movies/grab", { ...fields, title: TITLE, link: LINK });
    const location = response.headers.get("location") ?? "";
    const cookie = decodeURIComponent(response.headers.get("set-cookie") ?? "");
    const html = await harness.get(location);

    expect(harness.grabbed()).toHaveLength(1);
    expect(location).toBe(`${base}/search?results=${WORDS}`);
    expect(cookie).toContain('"action":{"href":"/queue","label":"Open queue"}');
    expect(rowOf(html, TITLE)).toContain("Already grabbed");
    expect(rowOf(html, "One.2020.720p.WEB-DL")).not.toContain("Already grabbed");
    expect(harness.asked).toEqual([WORDS]);
  });

  test.each([
    ["Grab anyway", "/movies/grab", "One.2020"],
    ["a grab", "/movies/grab", TITLE],
    ["a release accepted by now", "/movies/grab/anyway", TITLE],
  ])("that are gone leave the words after %s, unsearched", async (_, address, title) => {
    const harness = boot("movies", [release(TITLE)]);
    const itemId = harness.add("One");

    const response = await harness.post(address, {
      itemId: String(itemId),
      query: WORDS,
      title,
      link: LINK,
      override: "1",
    });
    const location = response.headers.get("location") ?? "";
    await harness.get(location);

    expect(location).toBe(`/movies/${String(itemId)}/search?words=${WORDS}`);
    expect(harness.asked).toEqual([]);
  });

  test("are where the question and a release accepted by now lead back to", async () => {
    const { harness, base, fields } = await searched();
    const back = `${base}/search?results=${WORDS}`;

    const question = await harness.post("/movies/grab/anyway", {
      ...fields,
      title: "One.2020",
      link: LINK,
    });
    const accepted = await harness.post("/movies/grab/anyway", {
      ...fields,
      title: TITLE,
      link: LINK,
    });

    expect(await question.text()).toContain(`href="${back}" class="button button--ghost"`);
    expect(accepted.headers.get("location")).toBe(back);
    expect(harness.asked).toEqual([WORDS]);
  });

  test("an address for results no longer kept searches nothing", async () => {
    const harness = boot("movies", [release(TITLE)]);
    const itemId = harness.add("One");

    const html = await harness.get(`/movies/${String(itemId)}/search?results=own+words`);

    expect(harness.asked).toEqual([]);
    expect(html).toContain("No search yet");
    expect(html).toContain('value="own words"');
  });
});

describe("a search opened from Wanted", () => {
  const BACK = "/wanted?kind=movies&sort=title#wanted-list";
  const BACK_HTML = 'href="/wanted?kind=movies&amp;sort=title#wanted-list"';
  const ENCODED = "return=%2Fwanted%3Fkind%3Dmovies%26sort%3Dtitle%23wanted-list";
  const TITLE = "One.2020.480p.WEB-DL.x264";

  test("offers the way back, and keeps it in the forms", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");
    const address = `/movies/${String(itemId)}/search?query=one&${ENCODED}`;

    const html = await harness.get(address);
    const unasked = await harness.get(`/movies/${String(itemId)}/search?${ENCODED}`);

    expect(html).toContain("Back to Wanted");
    expect(html).toContain(BACK_HTML);
    expect(unasked).toContain("Back to Wanted");
    expect(html.match(/name="return"/gv)).toHaveLength(2);
  });

  test("takes no other address back", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");

    const html = await harness.get(
      `/movies/${String(itemId)}/search?query=one&return=https%3A%2F%2Fexample.org%2Fwanted`,
    );

    expect(html).not.toContain("Back to Wanted");
    expect(html).not.toContain("example.org");
    expect(html).not.toContain('name="return"');
  });

  test("keeps the way back through grab anyway", async () => {
    const harness = boot("movies", [release(TITLE)]);
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: TITLE, link: LINK, query: "one" };

    const asked = await harness.post("/movies/grab/anyway", { ...fields, return: BACK });
    const html = await asked.text();
    const grabbed = await harness.post("/movies/grab", { ...fields, override: "1", return: BACK });

    expect(html).toContain('name="return"');
    expect(html).toContain(`search?${ENCODED}&amp;query=one"`);
    expect(grabbed.headers.get("location")).toBe(`/movies/${String(itemId)}/search?${ENCODED}&words=one`);
  });

  test("keeps the way back when a grab fails", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("One");
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const response = await harness.post("/movies/grab", {
      itemId: String(itemId),
      title: "One.2020.1080p.WEB-DL",
      link: LINK,
      return: BACK,
    });

    expect(response.headers.get("location")).toBe(`/movies/${String(itemId)}/search?${ENCODED}`);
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
      .query<{ id: number; season_id: number }, []>("SELECT id, season_id FROM episodes ORDER BY id DESC LIMIT 1")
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

  test("shows what is known of the release, and what the profile allows", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    const profile = harness.releases.createQualityProfile({
      name: "Any <b>",
      mediaType: "movies",
      qualities: [{ resolution: "1080p", source: "WEB-DL" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    harness.releases.setItemQualityProfile(itemId, profile.id);

    const response = await harness.post("/movies/grab/anyway", {
      itemId: String(itemId),
      title: "One.2020.480p.WEB-DL.x264.FRENCH",
      link: LINK,
      size: "2147483648",
      seeders: "0",
      indexer: '"<b>Only</b>"',
      published: "2026-01-02T03:04:05Z",
    });
    const facts = factsOf(await response.text());

    expect(response.status).toBe(200);
    expect(facts.Quality).toBe("480p · WEB-DL · H.264");
    expect(facts.Size).toBe("2.0 GB");
    expect(facts.Seeders).toBe("0");
    expect(facts.Language).toBe("French");
    expect(facts.Indexer).toBe("&quot;&lt;b&gt;Only&lt;/b&gt;&quot;");
    expect(facts.Published).toContain('<time datetime="2026-01-02T03:04:05.000Z"');
    expect(facts["Quality profile"]).toContain(
      `<a href="/settings/quality-profiles/${String(profile.id)}">Any &lt;b&gt;</a>`,
    );
    expect(facts["Quality profile"]).toContain("1080p WEB-DL · any language");
    // The link has a line of its own on a phone.
    expect(facts["Quality profile"]).toContain('<span class="facts__lead">');
    // The colon is separate, so that it can go when the name stands alone.
    expect(facts["Quality profile"]).toContain('<span class="facts__colon">:</span></span>');
    const styles = await Bun.file("public/css/app.css").text();
    expect(styles).toMatch(/\.facts__colon \{\s*display: none;/u);
    expect(facts["On disk"]).toBe("Nothing on disk yet.");
  });

  test("leaves out what is missing or cannot be true", async () => {
    const harness = boot("movies");
    const itemId = harness.add("One");
    const fields = { itemId: String(itemId), title: "One.2020", link: LINK };

    const bare = await harness.post("/movies/grab/anyway", fields);
    const forged = await harness.post("/movies/grab/anyway", {
      ...fields,
      size: "-1",
      seeders: "1e999",
      published: "<script>",
      indexer: "x".repeat(500),
    });
    const bareFacts = factsOf(await bare.text());
    const forgedFacts = factsOf(await forged.text());

    expect(Object.keys(bareFacts)).toEqual(["On disk", "Quality profile"]);
    expect(Object.keys(forgedFacts)).toEqual(["Indexer", "On disk", "Quality profile"]);
    expect(bareFacts["On disk"]).toBe("Nothing on disk yet.");
    expect(forgedFacts.Indexer).toBe("x".repeat(100));
  });

  test("carries what the results show to the question", async () => {
    const harness = boot("movies", [{ ...release("One.2020"), publishDate: "2026-01-02T03:04:05Z" }]);
    const itemId = harness.add("One");

    const html = await harness.get(`/movies/${String(itemId)}/search?query=one`);
    const row = rowOf(html, "One.2020");
    for (const field of [
      'name="size" value="1000"',
      'name="seeders" value="10"',
      'name="indexer" value="Only"',
      'name="published" value="2026-01-02T03:04:05Z"',
    ]) {
      expect(row).toContain(field);
    }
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
      `/tv/${String(itemId)}/search?season=${String(season)}&words=show+s01`,
    );
    const [data = {}] = harness.grabbed();
    expect(data.against).toBe("No recognizable quality");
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

  test("asks first for an episode as well", async () => {
    const episodeTitle = "Show.S01E01.1080p.WEB-DL";
    const harness = boot("tv", [release(episodeTitle)]);
    const { itemId, episode } = addSeries(harness);
    const folder = mkdtempSync(path.join(tmpdir(), "cevarr-on-disk-"));
    folders.push(folder);
    const filePath = path.join(folder, "pilot.mkv");
    writeFileSync(filePath, "episode");
    addEpisodeFile(harness, itemId, episode);
    harness.db
      .query("UPDATE media_files SET path = ?, relative_path = ?, quality = '1080p BluRay'")
      .run(filePath, "Show S01E01.mkv");
    const fields = {
      itemId: String(itemId),
      episode: String(episode),
      title: episodeTitle,
      link: LINK,
    };

    const search = await harness.get(`/tv/${String(itemId)}/search?episode=${String(episode)}&query=show`);
    const asked = await harness.post("/tv/grab", fields);

    const row = rowOf(search, episodeTitle);
    expect(row).toContain('action="/tv/grab/anyway"');
    expect(row).toContain("Worse than the file on disk: Show S01E01.mkv");
    expect(row).not.toContain('action="/tv/grab"');
    expect(await asked.text()).toContain("Worse than the file on disk");
    expect(harness.grabbed()).toEqual([]);

    await harness.post("/tv/grab", { ...fields, override: "1" });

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

describe("the trail above a page below a title", () => {
  test("leads from the library to the title, which the page does not repeat", async () => {
    const harness = boot("movies", [release("One.2020.1080p.WEB-DL")]);
    const itemId = harness.add("<Heat>");
    const base = `/movies/${String(itemId)}`;

    const pages = await Promise.all(["edit", "delete", "search"].map(async (page) => harness.get(`${base}/${page}`)));
    for (const html of pages) {
      expect(breadcrumbs(html)).toEqual([
        ["/movies", "Movies"],
        [base, "&lt;Heat&gt; (2020)"],
      ]);
      expect(html).not.toContain("Back to movie");
      expect(html).toContain('<h2 class="card__title visually-hidden">');
      expect(html).not.toContain("<Heat>");
    }
  });

  test("goes through the season and the search before grab anyway", async () => {
    const harness = boot("tv", [release("Show.S01.480p")]);
    const { itemId, season } = addSeries(harness);
    const base = `/tv/${String(itemId)}`;
    const seasonLink = [`${base}?season=${String(season)}#season-${String(season)}`, "Season 1"];

    const search = await harness.get(`${base}/search?season=${String(season)}`);
    const asked = await harness.post("/tv/grab/anyway", {
      itemId: String(itemId),
      season: String(season),
      title: "Show.S01.480p",
      link: LINK,
      query: "Show S01",
    });
    const question = await asked.text();

    expect(breadcrumbs(search).map(([, label]) => label)).toEqual(["TV", "Show (2020)", "Season 1"]);
    expect(breadcrumbs(search)[2]).toEqual(seasonLink as [string, string]);
    expect(breadcrumbs(question).map(([, label]) => label)).toEqual(["TV", "Show (2020)", "Season 1", "Manual search"]);
    expect(breadcrumbs(question)[3]?.[0]).toStartWith(`${base}/search?season=${String(season)}`);
  });
});
