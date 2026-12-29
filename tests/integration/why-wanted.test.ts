/* eslint-disable import/max-dependencies -- the test composes the pages, the job and the download service */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import type { DownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import { createJobHandlers } from "../../src/core/job-handlers";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { runMigrations } from "../../src/core/migrations";
import type { JobHandlerDeps, MoviesDeps } from "../../src/core/modules";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { APP_SETTINGS, createApp, createSeenReleases, loadConfig } from "../../src/core";
import { createSettingsService } from "../../src/core/settings";
import { ALL_MODULES } from "../../src/modules";
import { moviesRoutes } from "../../src/modules/movies/routes";
import { tvRoutes } from "../../src/modules/tv/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { blockedImportFacts } from "../../src/ui/search-outcome";
import { startFakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const client = startFakeClient();
const databases: TestDatabase[] = [];

afterEach(() => {
  client.reset();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

afterAll(async () => {
  await client.stop();
});

const PAST = "2020-01-05";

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

const FILM = release("Film.2020.1080p.WEB-DL.x264-GROUP", 1);
const EPISODE = release("Show.S01E01.1080p.WEB-DL.x264-GROUP", 2);
const NOT_TAKEN = "1 release found, 1 accepted, but the grab failed.";
/** A recording from a cinema screen, which no profile takes. */
const CAMERA = release("Film.2020.CAM.x264-GROUP", 3);

interface Search {
  releases: Release[];
  /** Names of indexers that fail while the search answers. */
  failing: string[];
  queries: string[];
}

interface Outcome {
  readonly episode_id: number | null;
}

type Harness = JobHandlerDeps &
  MoviesDeps & {
    readonly directory: string;
    /** The names of the events since the start. */
    readonly published: string[];
    readonly found: Search;
    readonly addItem: (module: "tv" | "movies", title: string) => number;
    readonly addShow: (count: number, title?: string) => { id: number; episodes: number[] };
    readonly page: (address: string) => Promise<string>;
    readonly post: (address: string, form?: Readonly<Record<string, string>>) => Promise<Response>;
    /** The stored outcomes, the item's own first. */
    readonly outcomes: (itemId: number) => Outcome[];
    /** Runs the scheduled backlog search of a module. */
    readonly backlog: (module: "tv" | "movies") => Promise<Record<string, unknown>>;
  };

function boot(releases: readonly Release[] = []): Harness {
  const database = createTestDatabase("cevarr-why-wanted-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  settings.set("general.timezone", "UTC");
  settings.set("downloads.delayMinutes", "0");
  const library = createLibraryRepository(db);
  const releasesRepository = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const registry = createIndexerRegistry(db, logger, settings);
  registry.add({
    name: "Fake",
    url: "http://localhost:1",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  const found: Search = { releases: [...releases], failing: [], queries: [] };
  const indexers: IndexerRegistry = {
    ...registry,
    enabled: () => registry.enabled(),
    select: (module) => registry.select(module),
    search: async ({ query, onFailure }): Promise<Release[]> => {
      found.queries.push(query);
      for (const [id, name] of found.failing.entries()) {
        onFailure?.({ id, name });
      }
      return [...found.releases];
    },
  };
  downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  mkdirSync(path.join(directory, "library"));
  library.addRootFolder("movies", path.join(directory, "library"));
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const published: string[] = [];
  const downloadsService: DownloadService = createDownloadService({
    publish: (event) => {
      published.push(event);
    },
    db,
    downloads,
    library,
    releases: releasesRepository,
    settings,
    logger,
    importPipeline,
  });
  const deps = {
    db,
    logger,
    settings,
    library,
    releases: releasesRepository,
    downloads,
    importPipeline,
    downloadsService,
    grabDecision: testGrabDecision(db, indexers),
    metadata: createTmdbClient({ db, settings, logger }),
    indexers,
    seenReleases: createSeenReleases(db),
    config: loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } }),
    tvdb: undefined,
  };
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService,
      metadata: deps.metadata,
      nav: [],
      modules: ALL_MODULES,
    }),
  );
  app.use(tvRoutes(deps));
  app.use(moviesRoutes(deps));

  function insert(table: string, row: Record<string, string | number | null>): number {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    return Number(db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  function addItem(module: "tv" | "movies", title: string): number {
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
      monitor: 1,
      created_at: PAST,
      updated_at: PAST,
    });
  }

  /** A series with one season of aired episodes. */
  function addShow(count: number, title = "Show"): { id: number; episodes: number[] } {
    const id = addItem("tv", title);
    insert("series", { item_id: id, network: "", status: "" });
    const season = insert("seasons", {
      series_id: id,
      season_number: 1,
      title: "Season 1",
      monitored: 1,
    });
    const episodes = Array.from({ length: count }, (_, index) =>
      insert("episodes", {
        series_id: id,
        season_id: season,
        episode_number: index + 1,
        title: `Episode ${String(index + 1)}`,
        air_date: PAST,
        monitored: 1,
      }),
    );
    return { id, episodes };
  }

  async function page(address: string): Promise<string> {
    const response = await app.handle(new Request(`http://localhost${address}`));
    return response.text();
  }

  async function post(address: string, form: Readonly<Record<string, string>> = {}): Promise<Response> {
    const response = await app.handle(
      new Request(`http://localhost${address}`, {
        method: "POST",
        body: new URLSearchParams(form),
      }),
    );
    return response;
  }

  const outcomes = (itemId: number): Outcome[] =>
    db
      .query<Outcome, [number]>(
        "SELECT episode_id, source, found, rejected, reason, grabbed_title, failed, failed_indexers FROM search_outcomes WHERE item_id = ? ORDER BY COALESCE(episode_id, 0)",
      )
      .all(itemId);

  /** Runs the scheduled backlog search of a module. */
  const backlog = async (module: "tv" | "movies"): Promise<Record<string, unknown>> => {
    const stats = await createJobHandlers(module).backlogSearch(deps);
    return stats;
  };

  return { ...deps, directory, published, found, addItem, addShow, page, post, outcomes, backlog };
}

describe("last search outcome", () => {
  test("says so when nothing has searched yet", async () => {
    const h = boot();
    const film = h.addItem("movies", "Film");
    expect(await h.page(`/movies/${String(film)}`)).toContain("No search recorded yet.");
  });

  test("keeps only the latest outcome and shows each kind", async () => {
    const h = boot();
    const film = h.addItem("movies", "Film");
    const address = `/movies/${String(film)}`;

    await h.post(`${address}/auto-search`);
    expect(await h.page(address)).toMatch(/Last search [^<]+: no releases found\./u);

    h.found.failing = ["<Broken>"];
    await h.post(`${address}/auto-search`);
    const failed = await h.page(address);
    expect(failed).toContain("no releases found. Search failed on &lt;Broken&gt;.");
    expect(failed).not.toContain("<Broken>");

    h.found.failing = [];
    h.found.releases = [CAMERA];
    await h.post(`${address}/auto-search`);
    expect(await h.page(address)).toMatch(/1 release found, not accepted\. Most common reason: [^.<]+\./u);
    h.found.releases = [CAMERA, release("Film.2020.TS.x264-GROUP", 4)];
    await h.post(`${address}/auto-search`);
    expect(await h.page(address)).toContain("2 releases found, none accepted.");
    expect(h.outcomes(film)).toHaveLength(1);
  });

  test("is shown only while the movie is wanted", async () => {
    const h = boot([FILM]);
    const film = h.addItem("movies", "Film");
    const address = `/movies/${String(film)}`;
    await h.post(`${address}/auto-search`);
    expect(h.outcomes(film)).toMatchObject([{ grabbed_title: FILM.title, source: "search" }]);
    expect(await h.page(address)).not.toContain("Last search");

    h.db.query("UPDATE downloads SET status = 'deleted'").run();
    expect(await h.page(address)).toContain(`1 release found. Grabbed ${FILM.title}.`);

    h.db
      .query(
        "INSERT INTO media_files (item_id, path, relative_path, size, quality, imported_at) VALUES (?, '/media/film.mkv', 'film.mkv', 1, '1080p WEB-DL', ?)",
      )
      .run(film, PAST);
    expect(await h.page(address)).not.toContain("Last search");
  });

  test("records the scheduled search without changing what it does", async () => {
    const h = boot([FILM]);
    const film = h.addItem("movies", "Film");
    expect(await h.backlog("movies")).toEqual({
      itemsSearched: 1,
      releasesFound: 1,
      grabbed: 1,
      delayed: 0,
    });
    expect(h.found.queries).toEqual(["Film 2020"]);
    expect(h.outcomes(film)).toMatchObject([{ source: "backlog", found: 1, rejected: 0 }]);
    h.db.query("UPDATE downloads SET status = 'deleted'").run();
    expect(await h.page(`/movies/${String(film)}`)).toContain("Last scheduled search");
  });

  test("still grabs when the outcome cannot be saved", async () => {
    const h = boot([FILM, EPISODE]);
    h.db.query("DROP TABLE search_outcomes").run();
    h.addItem("movies", "Film");
    expect(await h.backlog("movies")).toMatchObject({ grabbed: 1 });
    const show = h.addShow(1);
    await h.post(`/tv/${String(show.id)}/auto-search`);
    expect(h.downloads.listDownloadsByItem(show.id)).toHaveLength(1);
  });

  test("keeps one outcome per episode and shows it only on that episode", async () => {
    const h = boot([release("Show.S01E02.CAM.x264-GROUP", 5)]);
    const show = h.addShow(3);
    const other = h.addShow(1, "Other");
    const [first = 0, second = 0, third = 0] = show.episodes;
    await h.post(`/tv/${String(show.id)}/auto-search`, { episode: String(second) });

    expect(h.outcomes(show.id)).toMatchObject([{ episode_id: second, found: 1, rejected: 1 }]);
    const body = await h.page(`/tv/${String(show.id)}`);
    const row = (id: number): string => body.slice(body.indexOf(`id="episode-${String(id)}"`)).split("</tr>")[0] ?? "";
    expect(row(second)).toContain("1 found, none accepted");
    expect(body).not.toContain("No search recorded yet.");
    expect(row(first)).not.toContain("Searched");
    expect(row(third)).not.toContain("Searched");
    expect(await h.page(`/tv/${String(other.id)}`)).not.toContain("Searched");

    h.found.releases = [];
    await h.post(`/tv/${String(show.id)}/auto-search`, { episode: String(first) });
    expect(h.outcomes(show.id)).toMatchObject([
      { episode_id: first, found: 0 },
      { episode_id: second, found: 1 },
    ]);
  });

  test("says nothing of an episode that a search by series title did not find", async () => {
    const h = boot([release("Show.S01E02.CAM.x264-GROUP", 5)]);
    const show = h.addShow(6);
    const [, second = 0] = show.episodes;
    const expected = [
      { episode_id: null, found: 1 },
      { episode_id: second, found: 1 },
    ];

    await h.backlog("tv");
    expect(h.found.queries).toEqual(["Show"]);
    expect(h.outcomes(show.id)).toMatchObject(expected);

    await h.post(`/tv/${String(show.id)}/auto-search`);
    expect(h.outcomes(show.id)).toMatchObject(expected);
  });

  test("hides an episode outcome once the episode is downloading", async () => {
    const h = boot([EPISODE]);
    const show = h.addShow(2);
    await h.post(`/tv/${String(show.id)}/auto-search`);
    const body = await h.page(`/tv/${String(show.id)}`);
    expect(body.match(/Searched /gu)).toHaveLength(1);
    // The other episode is still missing, so the series keeps its line.
    expect(body).toContain("Last search ");
  });

  test("says what a delay holds back", async () => {
    const h = boot([release("Film.2020.1080p.BluRay.x264", 7)]);
    const film = h.addItem("movies", "Film");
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
    h.releases.setItemQualityProfile(film, profile.id);
    await h.post(`/movies/${String(film)}/auto-search`);
    expect(await h.page(`/movies/${String(film)}`)).toContain(
      "1 release found. A release below the cutoff is taken after 30 min without a better one.",
    );
  });

  test("shows a search whose release the client did not take", async () => {
    const h = boot([FILM]);
    const film = h.addItem("movies", "Film");
    client.reachable = false;
    await h.post(`/movies/${String(film)}/auto-search`);
    expect(await h.page(`/movies/${String(film)}`)).toContain(NOT_TAKEN);
    expect(await h.page("/wanted")).toContain(NOT_TAKEN);
  });

  test("shows the same for a scheduled search with the client disabled", async () => {
    const h = boot([FILM, CAMERA]);
    const film = h.addItem("movies", "Film");
    h.db.query("UPDATE download_clients SET enabled = 0").run();
    expect(await h.backlog("movies")).toMatchObject({ grabbed: 0 });
    expect(await h.page(`/movies/${String(film)}`)).toContain("2 releases found, 1 accepted, but the grab failed.");
  });

  test("says on an episode that the client did not take its release", async () => {
    const h = boot([EPISODE]);
    const show = h.addShow(2);
    const [first = 0, second = 0] = show.episodes;
    client.reachable = false;
    await h.post(`/tv/${String(show.id)}/auto-search`, { episode: String(first) });
    const body = await h.page(`/tv/${String(show.id)}`);
    const row = (id: number): string => body.slice(body.indexOf(`id="episode-${String(id)}"`)).split("</tr>")[0] ?? "";
    expect(row(first)).toContain("1 found, 1 accepted, but the grab failed");
    expect(row(second)).not.toContain("the grab failed");
  });

  test("escapes a release title", async () => {
    const h = boot([release("Film.2020.1080p.WEB-DL.x264-<b>", 6)]);
    const film = h.addItem("movies", "Film");
    await h.post(`/movies/${String(film)}/auto-search`);
    h.db.query("UPDATE downloads SET status = 'deleted'").run();
    const body = await h.page(`/movies/${String(film)}`);
    expect(body).toContain("Grabbed Film.2020.1080p.WEB-DL.x264-&lt;b&gt;.");
    expect(body).not.toContain("x264-<b>");
  });

  test("goes when the item is deleted", async () => {
    const h = boot();
    const show = h.addShow(1);
    await h.post(`/tv/${String(show.id)}/auto-search`);
    expect(h.outcomes(show.id)).toHaveLength(2);
    h.db.query("DELETE FROM episodes").run();
    expect(h.outcomes(show.id)).toHaveLength(1);
    h.db.query("DELETE FROM seasons").run();
    h.db.query("DELETE FROM series").run();
    h.db.query("DELETE FROM items WHERE id = ?").run(show.id);
    expect(h.outcomes(show.id)).toEqual([]);
  });
});

/** A movie whose finished download holds nothing to import. */
async function finished(): Promise<
  Harness & {
    film: number;
    folder: string;
    downloadId: number;
    events: () => readonly { data: Record<string, unknown> }[];
  }
> {
  const h = boot([FILM]);
  const film = h.addItem("movies", "Film");
  await h.post(`/movies/${String(film)}/auto-search`);
  const folder = path.join(h.directory, "finished");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "notes.txt"), "");
  const [download] = h.downloads.listDownloadsByItem(film);
  const hash = download?.clientId ?? "";
  client.torrents.set(hash, {
    hash,
    name: "finished",
    state: "uploading",
    progress: 1,
    save_path: h.directory,
    content_path: folder,
  });
  const events = (): readonly { data: Record<string, unknown> }[] =>
    h.downloads.listHistory({ itemId: film, eventType: "blocked" });
  return { ...h, film, folder, events, downloadId: download?.id ?? 0 };
}

describe("blocked import", () => {
  test("is recorded once however often the import is tried", async () => {
    const h = await finished();
    await h.downloadsService.poll();
    await h.downloadsService.poll();
    await expect(h.downloadsService.importDownload(h.downloadId, { sourcePath: h.folder })).rejects.toThrow(
      "No importable video files",
    );
    expect(h.events()).toHaveLength(1);
    expect(h.published).toEqual(["import.blocked"]);
    expect(h.events()[0]?.data).toMatchObject({
      downloadId: h.downloadId,
      releaseTitle: FILM.title,
      reason: `No importable video files found in ${h.folder}`,
    });
  });

  test("shows on the item page and in history, until imported", async () => {
    const h = await finished();
    await h.downloadsService.poll();
    const address = `/movies/${String(h.film)}`;
    const body = await h.page(address);
    expect(body).toContain("Blocked: No importable video files found in");
    expect(body).toContain(`href="${address}/import?download=${String(h.downloadId)}"`);
    expect(body).not.toContain("Last search");
    const history = await h.page("/history?event=blocked");
    expect(history).toContain("Import blocked");
    expect(history).toContain("No importable video files found in");

    writeFileSync(path.join(h.folder, "Film.2020.1080p.WEB-DL.mkv"), "x".repeat(1024));
    h.db.query("UPDATE downloads SET status = 'imported'").run();
    expect(await h.page(address)).not.toContain("Blocked: ");
  });
});

describe("blocked import text", () => {
  test("adds no full stop after a shortened reason", () => {
    const reason = `No importable video files found in ${"the folder of the release ".repeat(12)}`;
    const body = blockedImportFacts([{ downloadId: 1, releaseTitle: "Film", reason }], "/import");
    expect(body).toContain("… <a");
    expect(body).not.toContain("….");
  });
});
