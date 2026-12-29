/* eslint-disable import/max-dependencies -- integration test composes the tv module */
import { afterEach, describe, expect, test } from "bun:test";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { LibraryModule } from "../../src/core/libraries";
import { createLibraryRepository } from "../../src/core/library/repository";
import type { LibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { runMigrations } from "../../src/core/migrations";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createSeenReleases, loadConfig } from "../../src/core";
import { createSettingsService } from "../../src/core/settings";
import { tvRoutes } from "../../src/modules/tv/routes";
import { createTvService } from "../../src/modules/tv/service";
import type { SeriesDetail } from "../../src/modules/tv/service";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const TODAY = "2026-06-15";
const PAST = "2020-01-05";
const FUTURE = "2099-01-05";

interface EpisodeOptions {
  readonly airDate?: string | null;
  readonly monitored?: boolean;
  readonly title?: string;
  readonly tvdb?: readonly [number, number];
}

interface EpisodePlace {
  readonly seriesId: number;
  readonly seasonId: number;
  readonly number: number;
}

interface Harness {
  readonly library: LibraryRepository;
  readonly db: ReturnType<typeof createTestDatabase>["db"];
  readonly addSeries: (options?: { readonly monitor?: boolean; readonly title?: string }) => number;
  /** Releases handed to the download service by a grab from the page. */
  readonly grabbed: string[];
  /** The words one backlog run asks the indexers for. */
  readonly backlogWords: () => Promise<readonly string[]>;
  readonly addSeason: (seriesId: number, number: number, monitored?: boolean) => number;
  readonly addEpisode: (place: EpisodePlace, options?: EpisodeOptions) => number;
  readonly addFile: (seriesId: number, name: string, episodeIds?: readonly number[]) => number;
  readonly addDownload: (itemId: number, episodeId: number) => void;
  /** A stored search that found nothing for the episode. */
  readonly addSearch: (itemId: number, episodeId: number) => void;
  readonly detail: (itemId: number) => SeriesDetail;
  readonly states: (itemId: number) => Record<number, string>;
  readonly page: (path: string) => Promise<{ status: number; html: string }>;
  readonly post: (path: string, form?: Readonly<Record<string, string>>) => Promise<Response>;
}

function boot(module: LibraryModule = "tv"): Harness {
  const database = createTestDatabase("cevarr-tv-page-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "downloads.defaultClient", default: "1" },
  ]);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const grabbed: string[] = [];
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const deps = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    importPipeline,
    downloadsService: {
      ...downloadsService,
      grab: async (options: { readonly releaseTitle: string }): Promise<void> => {
        grabbed.push(options.releaseTitle);
      },
    },
    grabDecision: testGrabDecision(db),
    metadata: createTmdbClient({ db, settings, logger }),
    indexers: createIndexerRegistry(db, logger, settings),
    seenReleases: createSeenReleases(db),
    config: loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } }),
    tvdb: undefined,
  };
  const app = tvRoutes(deps, module);
  const service = createTvService(deps, module);
  const client = downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });

  function insert(table: string, row: Record<string, string | number | null>): number {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    return Number(db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  let series = 0;
  function addSeries(options: { readonly monitor?: boolean; readonly title?: string } = {}): number {
    series += 1;
    const id = insert("items", {
      module,
      type: "series",
      title: options.title ?? "Show",
      sort_title: "show",
      year: 2020,
      overview: "",
      provider: "tmdb",
      provider_id: `show-${String(series)}`,
      folder_path: "/media/tv/Show",
      status: "missing",
      monitor: options.monitor === false ? 0 : 1,
      created_at: PAST,
      updated_at: PAST,
    });
    insert("series", { item_id: id, network: "", status: "" });
    return id;
  }

  function addSeason(seriesId: number, number: number, monitored = true): number {
    return insert("seasons", {
      series_id: seriesId,
      season_number: number,
      title: `Season ${String(number)}`,
      monitored: monitored ? 1 : 0,
    });
  }

  function addEpisode(place: EpisodePlace, options: EpisodeOptions = {}): number {
    return insert("episodes", {
      series_id: place.seriesId,
      season_id: place.seasonId,
      episode_number: place.number,
      title: options.title ?? `Episode ${String(place.number)}`,
      air_date: options.airDate === undefined ? PAST : options.airDate,
      monitored: options.monitored === false ? 0 : 1,
      tvdb_season_number: options.tvdb?.[0] ?? null,
      tvdb_episode_number: options.tvdb?.[1] ?? null,
    });
  }

  function addFile(seriesId: number, name: string, episodeIds: readonly number[] = []): number {
    const id = insert("media_files", {
      item_id: seriesId,
      path: `/media/tv/Show/${name}`,
      relative_path: name,
      size: 1_500_000_000,
      quality: "1080p WEB-DL",
      imported_at: PAST,
    });
    for (const episodeId of episodeIds) {
      insert("episode_files", { media_file_id: id, episode_id: episodeId });
    }
    return id;
  }

  function addDownload(itemId: number, episodeId: number): void {
    downloads.createDownload({
      itemId,
      episodeId,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Show.Release.1080p",
      clientId: `hash-${String(episodeId)}`,
      category: "tv",
      status: "downloading",
      size: 1,
    });
  }

  function addSearch(itemId: number, episodeId: number): void {
    insert("search_outcomes", {
      item_id: itemId,
      episode_id: episodeId,
      searched_at: PAST,
      source: "backlog",
      found: 0,
      rejected: 0,
      failed: 0,
      failed_indexers: "[]",
    });
  }

  function detail(itemId: number): SeriesDetail {
    const found = service.getSeriesDetail(itemId, TODAY);
    if (found === null) {
      throw new Error("series not found");
    }
    return found;
  }

  function states(itemId: number): Record<number, string> {
    return Object.fromEntries(
      detail(itemId).seasons.flatMap((season) => season.episodes.map((episode) => [episode.id, episode.state])),
    );
  }

  async function page(path: string): Promise<{ status: number; html: string }> {
    const response = await app.handle(new Request(`http://localhost${path}`));
    return { status: response.status, html: await response.text() };
  }

  async function post(path: string, form?: Readonly<Record<string, string>>): Promise<Response> {
    const body = form === undefined ? undefined : new URLSearchParams(form);
    return app.handle(new Request(`http://localhost${path}`, { method: "POST", body }));
  }

  async function backlogWords(): Promise<readonly string[]> {
    const words: string[] = [];
    const indexers = {
      enabled: () => [{ id: 1, name: "First" }],
      search: async (options: { readonly query: string }) => {
        words.push(options.query);
        return [];
      },
    } as unknown as IndexerRegistry;
    await createJobHandlers("tv").backlogSearch({ ...deps, indexers });
    return words;
  }

  return {
    library,
    addSeries,
    addSeason,
    addEpisode,
    addFile,
    db,
    addDownload,
    addSearch,
    detail,
    states,
    page,
    post,
    grabbed,
    backlogWords,
  };
}

/** The markup of one episode row. */
function episodeRow(html: string, episodeId: number): string {
  const start = html.indexOf(`id="episode-${String(episodeId)}"`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</tr>", start));
}

/** The tag that opens the details of a season. */
function seasonDetails(html: string, seasonId: number): string {
  const start = html.indexOf(`id="season-${String(seasonId)}"`);
  expect(start).toBeGreaterThan(-1);
  return /<details[^>]*>/u.exec(html.slice(start))?.[0] ?? "";
}

describe("episode states", () => {
  test("follows the order of precedence", () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const onDisk = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 }, { monitored: false });
    const downloading = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 }, { monitored: false });
    const off = tv.addEpisode({ seriesId: show, seasonId: season, number: 3 }, { monitored: false, airDate: null });
    const undated = tv.addEpisode({ seriesId: show, seasonId: season, number: 4 }, { airDate: null });
    const later = tv.addEpisode({ seriesId: show, seasonId: season, number: 5 }, { airDate: FUTURE });
    const missing = tv.addEpisode({ seriesId: show, seasonId: season, number: 6 });
    const today = tv.addEpisode({ seriesId: show, seasonId: season, number: 7 }, { airDate: TODAY });
    const tomorrow = tv.addEpisode({ seriesId: show, seasonId: season, number: 8 }, { airDate: "2026-06-16" });
    tv.addFile(show, "Show.S01E01.mkv", [onDisk]);
    tv.addDownload(show, downloading);

    expect(tv.states(show)).toEqual({
      [onDisk]: "onDisk",
      [downloading]: "downloading",
      [off]: "notMonitored",
      [undated]: "noAirDate",
      [later]: "notYetAired",
      [missing]: "missing",
      [today]: "missing",
      [tomorrow]: "notYetAired",
    });
  });

  test("an episode is not monitored while its season or series is off", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1, false);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const off = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 }, { monitored: false });
    expect(tv.states(show)).toEqual({ [episode]: "notMonitored", [off]: "notMonitored" });
    const { html } = await tv.page(`/tv/${String(show)}?season=${String(season)}`);
    expect(episodeRow(html, episode)).toContain("Season is not monitored");
    expect(episodeRow(html, off)).not.toContain("is not monitored");

    const quiet = tv.addSeries({ monitor: false });
    const first = tv.addSeason(quiet, 1);
    const watched = tv.addEpisode({ seriesId: quiet, seasonId: first, number: 1 });
    const second = tv.addSeason(quiet, 2, false);
    const both = tv.addEpisode({ seriesId: quiet, seasonId: second, number: 1 });
    const other = await tv.page(`/tv/${String(quiet)}`);
    expect(episodeRow(other.html, watched)).toContain("Series is not monitored");
    expect(episodeRow(other.html, both)).toContain("Series and season are not monitored");
  });

  test("a file for two episodes shows on both, and every file of an episode shows", () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const first = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const second = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 });
    const double = tv.addFile(show, "Show.S01E01E02.mkv", [first]);
    const extra = tv.addFile(show, "Show.S01E02.REPACK.mkv", [second]);

    const [listed] = tv.detail(show).seasons;
    expect(listed?.episodes.map((episode) => episode.files.map((file) => file.id))).toEqual([
      [double],
      [double, extra],
    ]);
    expect(tv.states(show)).toEqual({ [first]: "onDisk", [second]: "onDisk" });
  });

  test("a file named with TVDB numbering lands on its episode", () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const first = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 }, { tvdb: [1, 1] });
    const second = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 }, { tvdb: [1, 3] });
    const file = tv.addFile(show, "Show.S01E03.mkv");

    expect(tv.states(show)).toEqual({ [first]: "missing", [second]: "onDisk" });
    expect(tv.detail(show).seasons[0]?.episodes[1]?.files[0]?.id).toBe(file);
    expect(tv.detail(show).unplacedFiles).toEqual([]);
  });

  test("an unplaced file leaves unknown episodes and a notice naming it", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const held = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const unknown = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 });
    const later = tv.addEpisode({ seriesId: show, seasonId: season, number: 3 }, { airDate: FUTURE });
    tv.addFile(show, "Show.S01E01.mkv", [held]);
    tv.addFile(show, "<b>extras</b>.mkv");

    expect(tv.states(show)).toEqual({
      [held]: "onDisk",
      [unknown]: "unknown",
      [later]: "notYetAired",
    });
    expect(tv.detail(show).seasons[0]?.missingCount).toBe(0);
    const { html } = await tv.page(`/tv/${String(show)}?season=${String(season)}`);
    const notice = html.slice(html.indexOf("series-notice"), html.indexOf('id="season-'));
    expect(notice).toContain("&lt;b&gt;extras&lt;/b&gt;.mkv");
    expect(notice).not.toContain("<b>extras");
    expect(notice).toContain(
      "Until it is linked to its episodes, Cevarr does not search for or grab any episode of this series on its own.",
    );
    expect(episodeRow(html, unknown)).toContain("Unknown");
    expect(episodeRow(html, unknown)).not.toContain("Missing");
  });

  test("shows no notice when every file is placed", async () => {
    const tv = boot();
    const show = tv.addSeries();
    tv.addEpisode({ seriesId: show, seasonId: tv.addSeason(show, 1), number: 1 });
    const { html } = await tv.page(`/tv/${String(show)}`);
    expect(html).not.toContain("series-notice");
  });
});

describe("seasons", () => {
  test("counts episodes and lists specials last", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const specials = tv.addSeason(show, 0);
    const first = tv.addSeason(show, 1);
    const second = tv.addSeason(show, 2);
    tv.addEpisode({ seriesId: show, seasonId: specials, number: 1 });
    const held = tv.addEpisode({ seriesId: show, seasonId: first, number: 1 });
    tv.addEpisode({ seriesId: show, seasonId: first, number: 2 });
    tv.addEpisode({ seriesId: show, seasonId: first, number: 3 }, { airDate: FUTURE });
    const done = tv.addEpisode({ seriesId: show, seasonId: second, number: 1 });
    tv.addFile(show, "Show.S01E01.mkv", [held]);
    tv.addFile(show, "Show.S02E01.mkv", [done]);

    expect(
      tv.detail(show).seasons.map(({ seasonNumber, onDiskCount, missingCount, episodes }) => ({
        seasonNumber,
        onDiskCount,
        missingCount,
        total: episodes.length,
      })),
    ).toEqual([
      { seasonNumber: 1, onDiskCount: 1, missingCount: 1, total: 3 },
      { seasonNumber: 2, onDiskCount: 1, missingCount: 0, total: 1 },
      { seasonNumber: 0, onDiskCount: 0, missingCount: 1, total: 1 },
    ]);
    const { html } = await tv.page(`/tv/${String(show)}`);
    expect(html).toMatch(
      /<nav class="page-head__crumb" aria-label="Breadcrumb">\s*<a class="back-link" href="\/tv">\s*TV\s*<\/a>\s*<\/nav>\s*<h1 /u,
    );
    expect(html).not.toMatch(/\/ ID /u);
    expect(html).toContain("1 of 3 on disk, 1 missing");
    expect(html).toContain("1 of 1 on disk<");
    expect(html).toContain("Specials");
    expect(html.indexOf(`id="season-${String(specials)}"`)).toBeGreaterThan(
      html.indexOf(`id="season-${String(second)}"`),
    );
  });

  test("opens the seasons with missing or downloading episodes", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const gap = tv.addSeason(show, 1);
    const busy = tv.addSeason(show, 2);
    const done = tv.addSeason(show, 3);
    tv.addEpisode({ seriesId: show, seasonId: gap, number: 1 });
    tv.addDownload(show, tv.addEpisode({ seriesId: show, seasonId: busy, number: 1 }));
    tv.addFile(show, "Show.S03E01.mkv", [tv.addEpisode({ seriesId: show, seasonId: done, number: 1 })]);

    expect(tv.detail(show).seasons.map((season) => season.open)).toEqual([true, true, false]);
    const { html } = await tv.page(`/tv/${String(show)}`);
    expect(seasonDetails(html, gap)).toContain("open");
    expect(seasonDetails(html, done)).not.toContain("open");

    const asked = await tv.page(`/tv/${String(show)}?season=${String(done)}`);
    expect(seasonDetails(asked.html, done)).toContain("open");
  });

  test("otherwise opens the newest aired season", () => {
    const tv = boot();
    const show = tv.addSeries();
    const specials = tv.addSeason(show, 0);
    const first = tv.addSeason(show, 1);
    const second = tv.addSeason(show, 2);
    const third = tv.addSeason(show, 3);
    tv.addFile(show, "Show.S00E01.mkv", [tv.addEpisode({ seriesId: show, seasonId: specials, number: 1 })]);
    tv.addFile(show, "Show.S01E01.mkv", [tv.addEpisode({ seriesId: show, seasonId: first, number: 1 })]);
    tv.addFile(show, "Show.S02E01.mkv", [tv.addEpisode({ seriesId: show, seasonId: second, number: 1 })]);
    tv.addEpisode({ seriesId: show, seasonId: third, number: 1 }, { airDate: FUTURE });

    expect(tv.detail(show).seasons.map((season) => season.open)).toEqual([false, true, false, false]);
  });
});

/** The season ids in the order the season cards are listed. */
function seasonOrder(html: string): number[] {
  return [...html.matchAll(/class="season" id="season-(?<id>\d+)"/gu)].map((match) => Number(match.groups?.id));
}

/** A show with one aired episode in each season, specials first. */
function showWithSeasons(tv: Harness, count: number): { show: number; seasons: number[] } {
  const show = tv.addSeries();
  const seasons = Array.from({ length: count }, (_, number) => {
    const season = tv.addSeason(show, number);
    tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    return season;
  });
  return { show, seasons };
}

describe("finding your way in a long series", () => {
  test("lists the newest season first and specials last", async () => {
    const tv = boot();
    const { show, seasons } = showWithSeasons(tv, 3);

    const { html } = await tv.page(`/tv/${String(show)}`);

    expect(seasonOrder(html)).toEqual([seasons[2], seasons[1], seasons[0]].map(Number));
  });

  test("says what is wanted at the top and links to the first wanted episode", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const specials = tv.addSeason(show, 0);
    tv.addEpisode({ seriesId: show, seasonId: specials, number: 1 });
    const first = tv.addSeason(show, 1);
    tv.addFile(show, "Show.S01E01.mkv", [tv.addEpisode({ seriesId: show, seasonId: first, number: 1 })]);
    const gap = tv.addEpisode({ seriesId: show, seasonId: first, number: 2 });
    tv.addEpisode({ seriesId: show, seasonId: tv.addSeason(show, 2), number: 1 });

    const { html } = await tv.page(`/tv/${String(show)}`);
    const line = `<a href="#episode-${String(gap)}">3 wanted, first S01E02</a>`;

    expect(html).toContain(line);
    expect(html.indexOf(line)).toBeLessThan(html.indexOf("detail__actions"));
  });

  test("names a single wanted episode without more to follow, and no line with none", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const gap = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });

    const one = await tv.page(`/tv/${String(show)}`);
    expect(one.html).toContain(`<a href="#episode-${String(gap)}">1 wanted: S01E01</a>`);

    tv.addFile(show, "Show.S01E01.mkv", [gap]);
    const none = await tv.page(`/tv/${String(show)}`);
    expect(none.html).not.toContain("series-missing");
  });

  test("links to each season when there are more than five", async () => {
    const tv = boot();
    const { show, seasons } = showWithSeasons(tv, 6);

    const { html } = await tv.page(`/tv/${String(show)}`);
    const nav = /<nav class="season-jumps"[^>]*>(?<links>.*?)<\/nav>/su.exec(html)?.groups?.links;
    const links = [...(nav ?? "").matchAll(/href="#season-(?<id>\d+)"[^>]*>\s*(?<name>[^<]*?)\s*</gu)];

    expect(links.map((link) => link.groups?.name)).toEqual(["S05", "S04", "S03", "S02", "S01", "Specials"]);
    expect(links.map((link) => Number(link.groups?.id))).toEqual(seasons.toReversed().map(Number));

    const other = boot();
    const { show: brief } = showWithSeasons(other, 5);
    const short = await other.page(`/tv/${String(brief)}`);
    expect(short.html).not.toContain("season-jumps");
  });

  test("a season says what the episodes not on disk are", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const place = (number: number): EpisodePlace => ({ seriesId: show, seasonId: season, number });
    tv.addEpisode(place(1));
    tv.addDownload(show, tv.addEpisode(place(2)));
    tv.addEpisode(place(3), { airDate: FUTURE });
    tv.addEpisode(place(4), { airDate: FUTURE });
    tv.addEpisode(place(5), { monitored: false });
    tv.addEpisode(place(6), { airDate: null });

    const { html } = await tv.page(`/tv/${String(show)}`);

    expect(html).toContain(
      "0 of 6 on disk, 1 missing, 1 downloading, 2 not yet aired, 1 not monitored, 1 no air date<",
    );
  });
});

describe("series page", () => {
  test("gives rows and seasons ids, names the buttons and keeps controls out of summaries", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 2);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 4 }, { title: '<i>"Pilot"</i>' });
    tv.addDownload(show, tv.addEpisode({ seriesId: show, seasonId: season, number: 5 }));

    const { html } = await tv.page(`/tv/${String(show)}`);
    expect(episodeRow(html, episode)).toContain('aria-label="Unmonitor S02E04"');
    expect(episodeRow(html, episode)).toContain("&lt;i&gt;&quot;Pilot&quot;&lt;/i&gt;");
    expect(html).not.toContain("<i>");
    expect(html).toContain('aria-label="Unmonitor season 2"');
    expect(html).toContain('href="/queue"');
    const summaries = html.match(/<summary[^>]*>.*?<\/summary>/gsu) ?? [];
    expect(summaries.length).toBeGreaterThan(0);
    for (const summary of summaries) {
      expect(summary).not.toMatch(/<(?:a|button|form|input|select)\b/u);
    }
  });
});

describe("monitor routes", () => {
  test("returns to the season and row that changed", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });

    const offSeason = await tv.post(`/tv/${String(show)}/seasons/${String(season)}/unmonitor`);
    expect(offSeason.headers.get("location")).toBe(
      `/tv/${String(show)}?season=${String(season)}#season-${String(season)}`,
    );
    expect(tv.library.findSeasonsBySeries(show)[0]?.monitored).toBe(false);
    expect(tv.library.findEpisodesBySeries(show)[0]?.monitored).toBe(true);

    const offEpisode = await tv.post(`/tv/${String(show)}/episodes/${String(episode)}/unmonitor`);
    expect(offEpisode.headers.get("location")).toBe(
      `/tv/${String(show)}?season=${String(season)}#episode-${String(episode)}`,
    );
    expect(tv.library.findEpisodesBySeries(show)[0]?.monitored).toBe(false);
  });

  test("answers not found for ids of another series, and changes nothing", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const other = tv.addSeries();
    const season = tv.addSeason(other, 1);
    const episode = tv.addEpisode({ seriesId: other, seasonId: season, number: 1 });

    const paths = [
      `/tv/${String(show)}/seasons/${String(season)}/unmonitor`,
      `/tv/${String(show)}/episodes/${String(episode)}/unmonitor`,
      `/tv/999/seasons/${String(season)}/unmonitor`,
      `/tv/999/episodes/${String(episode)}/unmonitor`,
      `/tv/${String(other)}/seasons/999/unmonitor`,
      `/tv/${String(other)}/episodes/abc/unmonitor`,
    ];
    const responses = await Promise.all(paths.map(async (path) => tv.post(path)));
    expect(responses.map((response) => response.status)).toEqual(paths.map(() => 404));
    const bodies = await Promise.all(responses.map(async (response) => response.text()));
    for (const body of bodies) {
      expect(body).toContain("Back to");
    }
    expect(tv.library.findSeasonsBySeries(other)[0]?.monitored).toBe(true);
    expect(tv.library.findEpisodesBySeries(other)[0]?.monitored).toBe(true);
  });
});

/** The words the search field of a search page starts with. */
function searchWords(html: string): string {
  const field = /<input[^>]*id="query"[^>]*>/u.exec(html)?.[0] ?? "";
  return /value="(?<words>[^"]*)"/u.exec(field)?.groups?.words ?? "";
}

/** An episode search says the words a backlog run asks for, and asks nothing itself. */
async function checkEpisodeSearch(tvdb?: readonly [number, number]): Promise<void> {
  const tv = boot();
  const show = tv.addSeries();
  const season = tv.addSeason(show, 2);
  const episode = tv.addEpisode(
    { seriesId: show, seasonId: season, number: 4 },
    { title: "Pilot", ...(tvdb === undefined ? {} : { tvdb }) },
  );

  const { status, html } = await tv.page(`/tv/${String(show)}/search?episode=${String(episode)}`);

  expect(status).toBe(200);
  const words = tvdb === undefined ? "Show S02E04" : "Show S03E07";
  expect(searchWords(html)).toBe(words);
  expect(await tv.backlogWords()).toEqual([words]);
  expect(html).toContain("No search yet");
  expect(html).toContain("Episode S02E04, Pilot");
  expect(html).toContain("Nothing on disk yet.");
  expect(html).toContain(`href="/tv/${String(show)}?season=${String(season)}#episode-${String(episode)}"`);
}

describe("search from an episode or a season", () => {
  test("an episode search starts with the words the backlog search uses", async () => {
    await Promise.all([checkEpisodeSearch(), checkEpisodeSearch([3, 7])]);
  });

  test("a season search uses the mapped season, or the stored one when they differ", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const mapped = tv.addSeason(show, 2);
    tv.addEpisode({ seriesId: show, seasonId: mapped, number: 1 }, { tvdb: [5, 1] });
    tv.addEpisode({ seriesId: show, seasonId: mapped, number: 2 }, { tvdb: [5, 2] });
    const partly = tv.addSeason(show, 4);
    tv.addEpisode({ seriesId: show, seasonId: partly, number: 1 }, { tvdb: [6, 9] });
    tv.addEpisode({ seriesId: show, seasonId: partly, number: 2 });
    const split = tv.addSeason(show, 3);
    tv.addEpisode({ seriesId: show, seasonId: split, number: 1 }, { tvdb: [6, 1] });
    tv.addEpisode({ seriesId: show, seasonId: split, number: 2 }, { tvdb: [7, 1] });
    const specials = tv.addSeason(show, 0);

    const words = async (seasonId: number): Promise<string> => {
      const { html } = await tv.page(`/tv/${String(show)}/search?season=${String(seasonId)}`);
      return searchWords(html);
    };

    expect(await words(mapped)).toBe("Show S05");
    expect(await words(partly)).toBe("Show S04");
    expect(await words(split)).toBe("Show S03");
    expect(await words(specials)).toBe("Show S00");
    const { html } = await tv.page(`/tv/${String(show)}/search?season=${String(mapped)}`);
    expect(html).toContain("Season 2");
    expect(html).toContain("0 of 2 on disk, 2 missing.");
    expect(html).toContain(`href="/tv/${String(show)}?season=${String(mapped)}#season-${String(mapped)}"`);
  });

  test("credits TheTVDB only where its episode numbers are used", async () => {
    const tv = boot();
    const plain = tv.addSeries();
    tv.addEpisode({ seriesId: plain, seasonId: tv.addSeason(plain, 1), number: 1 });
    const mapped = tv.addSeries({ title: "Mapped" });
    const season = tv.addSeason(mapped, 1);
    tv.addEpisode({ seriesId: mapped, seasonId: season, number: 1 }, { tvdb: [2, 1] });

    const without = await tv.page(`/tv/${String(plain)}`);
    const credited = await tv.page(`/tv/${String(mapped)}`);

    expect(without.html).not.toContain("https://thetvdb.com/");
    expect(credited.html).toContain('href="https://thetvdb.com/"');
  });

  test("the manual search links carry the words the search page suggests", async () => {
    const tv = boot();
    const show = tv.addSeries({ title: 'Law & "Order"' });
    const season = tv.addSeason(show, 2);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 4 }, { tvdb: [3, 7] });

    const { html } = await tv.page(`/tv/${String(show)}?season=${String(season)}`);
    const links = [...html.matchAll(/href="(?<href>\/tv\/\d+\/search\?[^"]*)"/gu)].map(
      (match) => match.groups?.href ?? "",
    );
    const words = links.map((href) => new URL(href, "http://localhost").searchParams.get("query"));

    expect(words.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
      'Law & "Order"',
      'Law & "Order" S03',
      'Law & "Order" S03E07',
    ]);
    const arrived = await Promise.all(links.map(async (href) => tv.page(href)));
    expect(arrived.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(links).toContain(`/tv/${String(show)}/search?episode=${String(episode)}&query=Law+%26+%22Order%22+S03E07`);
  });

  test("says what is on disk for the episode and escapes its title", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const held = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 }, { title: "<b>x" });
    const coming = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 });
    tv.addFile(show, "Show.S01E01.mkv", [held]);
    tv.addDownload(show, coming);

    const first = await tv.page(`/tv/${String(show)}/search?episode=${String(held)}`);
    expect(first.html).toContain("On disk: 1080p WEB-DL, ");
    expect(first.html).toContain("&lt;b&gt;x");
    expect(first.html).not.toContain("<b>x");
    const second = await tv.page(`/tv/${String(show)}/search?episode=${String(coming)}`);
    expect(second.html).toContain("Downloading, not on disk yet.");
  });

  test("says that the quality of a file is not known", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const held = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    tv.addFile(show, "Show.S01E01.mkv", [held]);
    tv.db.run("UPDATE media_files SET quality = NULL");

    const search = await tv.page(`/tv/${String(show)}/search?episode=${String(held)}`);
    const series = await tv.page(`/tv/${String(show)}?season=${String(season)}`);

    expect(search.html).toContain("On disk: Quality unknown, ");
    expect(series.html).toContain("Quality unknown, ");
  });

  test("an episode or season that is not of this series gives the not found page", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const other = tv.addSeries();
    const foreignSeason = tv.addSeason(other, 1);
    const foreign = tv.addEpisode({ seriesId: other, seasonId: foreignSeason, number: 1 });
    const scopes = [
      `episode=${String(foreign)}`,
      `season=${String(foreignSeason)}`,
      "episode=9999",
      "season=9999",
      "episode=abc",
      "episode=",
      "season=1.0",
      `episode=${String(episode)}&season=${String(season)}`,
    ];

    const statuses = await Promise.all(
      scopes.map(async (scope) => {
        const { status } = await tv.page(`/tv/${String(show)}/search?${scope}`);
        return [scope, status];
      }),
    );
    expect(statuses).toEqual(scopes.map((scope) => [scope, 404]));
    const posted = await tv.post("/tv/grab", {
      itemId: String(show),
      title: "Show.S01E01",
      link: "magnet:?x",
      episode: String(foreign),
    });
    expect(posted.status).toBe(404);
    expect(tv.grabbed).toEqual([]);
  });

  test("keeps the scope through a search and after a grab", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });

    const searched = await tv.page(`/tv/${String(show)}/search?query=other+words&episode=${String(episode)}`);
    expect(searchWords(searched.html)).toBe("other words");
    expect(searched.html).toContain(`name="episode" value="${String(episode)}"`);

    const grabScoped = async (field: "episode" | "season", id: number): Promise<void> => {
      const grabbed = await tv.post("/tv/grab", {
        itemId: String(show),
        title: "Show.S01E01.1080p.WEB-DL",
        link: "magnet:?x",
        [field]: String(id),
      });
      expect(grabbed.status).toBe(303);
      expect(grabbed.headers.get("location")).toBe(`/tv/${String(show)}/search?${field}=${String(id)}`);
    };
    await grabScoped("episode", episode);
    await grabScoped("season", season);
    const unlinked = await tv.post("/tv/grab", {
      itemId: String(show),
      title: "",
      link: "",
      episode: String(episode),
    });
    expect(unlinked.headers.get("location")).toBe(`/tv/${String(show)}/search?episode=${String(episode)}`);
    expect(tv.grabbed).toEqual(["Show.S01E01.1080p.WEB-DL", "Show.S01E01.1080p.WEB-DL"]);
  });

  test("a missing episode with no stored search says it was not searched", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const unsearched = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const searched = tv.addEpisode({ seriesId: show, seasonId: season, number: 2 });
    const onDisk = tv.addEpisode({ seriesId: show, seasonId: season, number: 3 });
    tv.addFile(show, "Show.S01E03.mkv", [onDisk]);
    tv.addSearch(show, searched);

    const { html } = await tv.page(`/tv/${String(show)}`);
    const note = "Not searched on its own yet";

    expect(episodeRow(html, unsearched)).toContain(note);
    expect(episodeRow(html, searched)).not.toContain(note);
    expect(episodeRow(html, searched)).toContain("Searched ");
    expect(episodeRow(html, onDisk)).not.toContain(note);
  });

  test("every episode and season has a named search button", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 2);
    const specials = tv.addSeason(show, 0);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 4 });

    const { html } = await tv.page(`/tv/${String(show)}?season=${String(season)}`);

    expect(episodeRow(html, episode)).toContain(
      `href="/tv/${String(show)}/search?episode=${String(episode)}&query=Show+S02E04"`,
    );
    expect(html).toContain(`href="/tv/${String(show)}/search?query=Show"`);
    expect(episodeRow(html, episode)).toContain('aria-label="Manual search S02E04"');
    expect(html).toContain(`href="/tv/${String(show)}/search?season=${String(season)}&query=Show+S02"`);
    expect(html).toContain('aria-label="Manual search season 2"');
    expect(html).toContain(`href="/tv/${String(show)}/search?season=${String(specials)}&query=Show+S00"`);
    expect(html).toContain('aria-label="Manual search specials"');
  });

  test("the library says how many episodes each series has wanted, on every view", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    tv.addEpisode({ seriesId: show, seasonId: season, number: 2 });
    const one = tv.addSeries({ title: "Other" });
    tv.addEpisode({ seriesId: one, seasonId: tv.addSeason(one, 1), number: 1 });

    const onDisk = tv.addSeries({ title: "Complete" });
    const full = tv.addEpisode({ seriesId: onDisk, seasonId: tv.addSeason(onDisk, 1), number: 1 });
    tv.addFile(onDisk, "Complete.S01E01.mkv", [full]);

    const views = ["/tv", "/tv?filter=wanted", "/tv?filter=monitored"];
    const pages = await Promise.all(views.map(async (view) => tv.page(view)));
    for (const { html } of pages) {
      expect(html).toContain('<span class="table__count">· 2 episodes</span>');
      expect(html).toContain('<span class="table__count">· 1 episode</span>');
      expect(html).not.toContain("· 0 episode");
    }
  });
});

/** The media files part of a series page. */
function mediaFilesCard(html: string): string {
  const start = html.indexOf("Media files");
  return html.slice(start, html.indexOf(">History<", start));
}

describe("media files by season", () => {
  test("groups them, unplaced files first and a file over two seasons once", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const first = tv.addSeason(show, 1);
    const second = tv.addSeason(show, 2);
    const one = tv.addEpisode({ seriesId: show, seasonId: first, number: 1 });
    const two = tv.addEpisode({ seriesId: show, seasonId: second, number: 1 });
    const later = tv.addFile(show, "Later.mkv", [two]);
    tv.addFile(show, "Both.mkv", [one, two]);
    tv.addFile(show, 'Loose "<x>".mkv');

    const { html } = await tv.page(`/tv/${String(show)}`);
    const card = mediaFilesCard(html);

    expect(card.split("Both.mkv")).toHaveLength(2);
    expect(card.indexOf("Loose")).toBeLessThan(card.indexOf("<details"));
    expect(card).not.toContain("<x>");
    expect(card.indexOf("Season 1")).toBeLessThan(card.indexOf("Both.mkv"));
    expect(card.indexOf("Both.mkv")).toBeLessThan(card.indexOf("Season 2"));
    expect(card.indexOf("Season 2")).toBeLessThan(card.indexOf("Later.mkv"));
    expect(card).toContain("1 file · 1.4 GB");
    expect(card).toContain(`id="media-file-${String(later)}"`);
    expect(card.match(/<details[^>]*\sopen/gu)).toHaveLength(2);
  });

  test("folds the seasons when the list is long", async () => {
    const tv = boot();
    const show = tv.addSeries();
    const season = tv.addSeason(show, 1);
    const episode = tv.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    for (let number = 1; number <= 21; number += 1) {
      tv.addFile(show, `File.${String(number)}.mkv`, [episode]);
    }

    const { html } = await tv.page(`/tv/${String(show)}`);
    const card = mediaFilesCard(html);

    expect(card).toMatch(/<details[^>]*>/u);
    expect(card).not.toMatch(/<details[^>]*\sopen/u);
    expect(card).toContain("21 files · ");
  });
});

test("every link of a series page stays in the library of the series", async () => {
  const app = boot("movies");
  const id = app.addSeries();
  const seasonId = app.addSeason(id, 1);
  const episodeId = app.addEpisode({ seriesId: id, seasonId, number: 1 });
  app.addEpisode({ seriesId: id, seasonId, number: 2 });
  const fileId = app.addFile(id, "Show.S01E01.mkv", [episodeId]);
  app.addFile(id, "extra.mkv");

  const paths = [
    `/movies/${String(id)}`,
    `/movies/${String(id)}/files/${String(fileId)}/episodes`,
    "/movies",
    "/movies/add",
  ];
  for (const { status, html } of await Promise.all(paths.map(async (path) => app.page(path)))) {
    expect(status).toBe(200);
    expect(html).toContain('"/movies');
    expect(html).not.toMatch(/(?:href|action)="\/tv/u);
  }

  const answer = await app.post(`/movies/${String(id)}/seasons/${String(seasonId)}/unmonitor`);
  expect(answer.headers.get("location")).toStartWith(`/movies/${String(id)}?season=`);
  const elsewhere = await app.page(`/tv/${String(id)}`);
  expect(elsewhere.status).toBe(404);
});
