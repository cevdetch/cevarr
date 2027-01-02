/* eslint-disable import/max-dependencies -- integration tests compose the TV app with TMDB fixtures */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { TmdbError } from "../../src/core/metadata/types";
import type { EpisodeDetails, MetadataProvider, SeasonDetails } from "../../src/core/metadata/types";
import { createImportPipeline } from "../../src/core/import/service";
import type { Release } from "../../src/core/indexers/types";
import { createWanted } from "../../src/core/releases/wanted";
import { createLogger } from "../../src/core/logging";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { placeFiles } from "../../src/core/library/scan/place-files";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { testGrabDecision } from "../fixtures/grab-decision";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const apps: LibraryApp[] = [];
const databases: TestDatabase[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const database of databases.splice(0)) {
    database.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface MockShow {
  readonly id: string;
  readonly name: string;
  readonly seasons: readonly SeasonDetails[];
  readonly episodesBySeason: Readonly<Record<number, readonly EpisodeDetails[] | "404">>;
}

function showMetadata(
  getShow: () => MockShow,
  onSeasonFetch?: (seasonNumber: number) => Promise<void>,
): MetadataProvider {
  return {
    searchMovies: async () => [],
    getMovie: async () => {
      throw new Error("not used");
    },
    searchSeries: async () => {
      const show = getShow();
      return [{ id: show.id, name: show.name, firstAirDate: "2020-01-01", overview: "", posterPath: null }];
    },
    getSeries: async () => {
      const show = getShow();
      return {
        id: show.id,
        name: show.name,
        firstAirDate: "2020-01-01",
        overview: "A show with specials.",
        posterPath: null,
        originalLanguage: "en",
        titles: [],
        seasons: show.seasons,
      };
    },
    getSeasonEpisodes: async (_id, seasonNumber) => {
      if (onSeasonFetch !== undefined) {
        await onSeasonFetch(seasonNumber);
      }
      const entry = getShow().episodesBySeason[seasonNumber];
      if (entry === "404") {
        throw new TmdbError("Not found", 404);
      }
      return [...(entry ?? [])];
    },
    getMovieExternalIds: async () => ({ imdbId: null }),
    getSeriesExternalIds: async () => ({ imdbId: null, tvdbId: null }),
    findById: async () => {
      throw new Error("not used");
    },
    getList: async () => {
      throw new Error("not used");
    },
    getCollection: async () => {
      throw new Error("not used");
    },
  };
}

const DEFAULT_SHOW: MockShow = {
  id: "500",
  name: "Doctor Example",
  seasons: [
    { seasonNumber: 0, title: "Specials", overview: "Holiday specials", posterPath: null },
    { seasonNumber: 1, title: "Season 1", overview: "First run", posterPath: null },
    { seasonNumber: 2, title: "Season 2", overview: "Second run", posterPath: null },
  ],
  episodesBySeason: {
    0: [
      {
        seasonNumber: 0,
        episodeNumber: 1,
        title: "Christmas Special",
        airDate: "2020-12-25",
        runtime: 60,
        overview: "",
        stillPath: "",
      },
      {
        seasonNumber: 0,
        episodeNumber: 2,
        title: "New Year Special",
        airDate: "2021-01-01",
        runtime: 60,
        overview: "",
        stillPath: "",
      },
    ],
    1: [
      {
        seasonNumber: 1,
        episodeNumber: 1,
        title: "Pilot",
        airDate: "2020-01-01",
        runtime: 45,
        overview: "",
        stillPath: "",
      },
    ],
    2: [
      {
        seasonNumber: 2,
        episodeNumber: 1,
        title: "Return",
        airDate: "2021-02-01",
        runtime: 45,
        overview: "",
        stillPath: "",
      },
    ],
  },
};

async function bootTv(
  getShow: () => MockShow = () => DEFAULT_SHOW,
  onSeasonFetch?: (seasonNumber: number) => Promise<void>,
): Promise<LibraryApp> {
  const app = await bootLibraryApp({ modules: ["tv", "anime"], metadata: showMetadata(getShow, onSeasonFetch) });
  apps.push(app);
  app.library.addRootFolder("tv", "/media/tv");
  return app;
}

function fakeRelease(title: string): Release {
  return {
    title,
    size: 1_000_000_000,
    seeders: 20,
    leechers: 1,
    peers: 21,
    infohash: null,
    guid: title,
    indexer: "Indexer",
    category: null,
    publishDate: "2021-01-01",
    link: `magnet:?xt=urn:btih:${title.replaceAll(/[^a-z0-9]/giu, "").slice(0, 32)}`,
  };
}

describe("series specials (season 0) storage and display", () => {
  test("configure page lists Specials last and unchecked by default, and add stores season 0 unmonitored without changing wanted counts", async () => {
    const app = await bootTv();

    const configure = await app.get("/tv/add/500/configure");
    expect(configure.status).toBe(200);
    expect(configure.html).toContain("Specials");
    expect(configure.html.indexOf('name="season-0-monitored"')).toBeGreaterThan(
      configure.html.indexOf('name="season-2-monitored"'),
    );
    expect(/<input[^>]*name="season-0-monitored"[^>]*>/u.exec(configure.html)?.[0]).not.toContain("checked");
    expect(/<input[^>]*name="season-1-monitored"[^>]*>/u.exec(configure.html)?.[0]).toContain("checked");
    expect(/<input[^>]*name="season-2-monitored"[^>]*>/u.exec(configure.html)?.[0]).toContain("checked");

    // Rejected add preserves unchecked/checked state of Specials.
    const rejected = await app.post("/tv/add/500/configure", [
      ["title", " "],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-0-monitored", "on"],
      ["season-1-monitored", "on"],
    ]);
    const rejectedHtml = await rejected.text();
    expect(/<input[^>]*name="season-0-monitored"[^>]*>/u.exec(rejectedHtml)?.[0]).toContain("checked");
    expect(/<input[^>]*name="season-2-monitored"[^>]*>/u.exec(rejectedHtml)?.[0]).not.toContain("checked");

    // Adding with default checkboxes (seasons 1 and 2 checked, season 0 unchecked).
    const added = await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    expect(added.status).toBe(303);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected added series");
    }

    const seasons = app.library.findSeasonsBySeries(item.id);
    expect(seasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);
    const specialsSeason = seasons.find(({ seasonNumber }) => seasonNumber === 0);
    const episodes = app.library.findEpisodesBySeries(item.id);
    expect(
      episodes
        .filter(({ seasonId }) => seasonId === specialsSeason?.id)
        .map(({ episodeNumber, title, monitored, absoluteNumber }) => [
          episodeNumber,
          title,
          monitored,
          absoluteNumber,
        ]),
    ).toEqual([
      [1, "Christmas Special", false, null],
      [2, "New Year Special", false, null],
    ]);

    // Missing and wanted counts only count the 2 regular monitored episodes, not the 2 unmonitored specials.
    const wanted = createWanted({ db: app.db, settings: app.settings });
    expect(wanted.missing("tv")).toHaveLength(2);
    expect(wanted.standings([item.id]).get(item.id)).toEqual({ status: "wanted", missing: 2, stopped: false });

    // Even with a further version on the series, unmonitored specials do not add to missing counts.
    app.insert("item_versions", { item_id: item.id, name: "4K", monitor: 1, created_at: "2020-01-01" });
    expect(wanted.standings([item.id]).get(item.id)).toEqual({ status: "wanted", missing: 4, stopped: false });

    // Series page shows Specials last, collapsed, unmonitored, with its episodes listed.
    const detail = await app.get(`/tv/${String(item.id)}`);
    expect(detail.status).toBe(200);
    expect(detail.html).toContain("Specials");
    expect(detail.html).toContain("Christmas Special");
    expect(detail.html).toContain("New Year Special");
    expect(detail.html).toContain("0 of 2 on disk, 2 not monitored");
    expect(detail.html).toContain("2 wanted, first S01E01");
    expect(detail.html.indexOf(`id="season-${String(specialsSeason?.id)}"`)).toBeGreaterThan(
      detail.html.indexOf("Season 1"),
    );
    const specialsBlock = new RegExp(
      `id="season-${String(specialsSeason?.id)}">[\\s\\S]*?<details(?<attrs>[^>]*)>`,
      "u",
    ).exec(detail.html)?.groups?.attrs;
    expect(specialsBlock).not.toContain("open");
  });

  test("checking Specials on the configure page stores season 0 and its episodes as monitored, and keeps anime absolute numbering separate", async () => {
    const app = await bootTv();
    app.library.addRootFolder("anime", "/media/anime");

    const added = await app.post("/anime/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-0-monitored", "on"],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    expect(added.status).toBe(303);
    const [item] = app.library.findItems({ module: "anime", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected anime series");
    }

    const seasons = app.library.findSeasonsBySeries(item.id);
    expect(seasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual([
      [0, true],
      [1, true],
      [2, true],
    ]);
    expect(
      app.library
        .findEpisodesBySeries(item.id)
        .map(({ title, monitored, absoluteNumber }) => [title, monitored, absoluteNumber]),
    ).toEqual([
      ["Christmas Special", true, null],
      ["New Year Special", true, null],
      ["Pilot", true, 1],
      ["Return", true, 2],
    ]);
  });

  test("an existing complete series gets season 0 unmonitored on metadata refresh and stays available and complete", async () => {
    let show = DEFAULT_SHOW;
    const app = await bootTv(() => show);
    const seriesId = app.addSeries("Doctor Example");
    app.db.run("UPDATE items SET provider_id = '500' WHERE id = ?", [seriesId]);
    const s1 = app.addSeason(seriesId, 1);
    const s2 = app.addSeason(seriesId, 2);
    const ep1 = app.addEpisode({ seriesId, seasonId: s1, number: 1 }, { title: "Pilot", airDate: "2020-01-01" });
    const ep2 = app.addEpisode({ seriesId, seasonId: s2, number: 1 }, { title: "Return", airDate: "2021-02-01" });
    app.addFile(seriesId, "Doctor.Example.S01E01.mkv", { episodes: [ep1] });
    app.addFile(seriesId, "Doctor.Example.S02E01.mkv", { episodes: [ep2] });

    const wanted = createWanted({ db: app.db, settings: app.settings });
    expect(wanted.standings([seriesId]).get(seriesId)).toEqual({ status: "available", missing: 0, stopped: false });
    expect(wanted.complete([seriesId]).has(seriesId)).toBe(true);

    // Refresh metadata brings in season 0 unmonitored without changing status or completion.
    const refreshed = await app.post(`/tv/${String(seriesId)}/refresh`);
    expect(refreshed.status).toBe(303);

    const seasons = app.library.findSeasonsBySeries(seriesId);
    expect(seasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);
    expect(wanted.standings([seriesId]).get(seriesId)).toEqual({ status: "available", missing: 0, stopped: false });
    expect(wanted.complete([seriesId]).has(seriesId)).toBe(true);
    expect(wanted.missing("tv")).toEqual([]);

    // Once the user monitors Specials, a newly added TMDB special starts monitored on the next refresh.
    const specialsSeason = seasons.find(({ seasonNumber }) => seasonNumber === 0);
    if (specialsSeason === undefined) {
      throw new Error("expected specials season");
    }
    await app.post(`/tv/${String(seriesId)}/seasons/${String(specialsSeason.id)}/monitor`);
    show = {
      ...DEFAULT_SHOW,
      episodesBySeason: {
        ...DEFAULT_SHOW.episodesBySeason,
        0: [
          ...(DEFAULT_SHOW.episodesBySeason[0] === "404" ? [] : (DEFAULT_SHOW.episodesBySeason[0] ?? [])),
          {
            seasonNumber: 0,
            episodeNumber: 3,
            title: "Anniversary Special",
            airDate: "2022-05-01",
            runtime: 60,
            overview: "",
            stillPath: "",
          },
        ],
      },
    };
    await app.post(`/tv/${String(seriesId)}/refresh`);
    const anniversary = app.library
      .findEpisodesBySeries(seriesId)
      .find((episode) => episode.title === "Anniversary Special");
    expect(anniversary?.monitored).toBe(true);
  });

  test("unlinked S00Exx files neither auto-link by number nor stop the series while S00E00 still stops it", async () => {
    const app = await bootTv();
    await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected series");
    }

    // Scanning an S00E01 file into a series with season 0 does not auto-link by number or stop the series.
    placeFiles({ db: app.db, library: app.library }, item.id, {
      type: "series",
      year: 2020,
      files: [
        {
          path: "/media/tv/Doctor Example/Specials/Doctor.Example.S00E01.mkv",
          relativePath: "Doctor Example/Specials/Doctor.Example.S00E01.mkv",
          size: 100,
        },
      ],
    });
    const wanted = createWanted({ db: app.db, settings: app.settings });
    const held = wanted.seriesFiles(item.id);
    expect(held.unplaced).toEqual([]);
    expect([...held.episodes.keys()]).toEqual([]);
    expect(wanted.standings([item.id]).get(item.id)).toEqual({ status: "wanted", missing: 2, stopped: false });

    // S00E00 still stops the series as unplaced.
    app.addFile(item.id, "Doctor.Example.S00E00.mkv");
    expect(wanted.standings([item.id]).get(item.id)?.stopped).toBe(true);
  });

  test("a TMDB 404 on season 0 or a malformed season without season_number does not break add or create bogus specials", async () => {
    const app = await bootTv(() => ({
      ...DEFAULT_SHOW,
      episodesBySeason: { ...DEFAULT_SHOW.episodesBySeason, 0: "404" },
    }));
    const added = await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    expect(added.status).toBe(303);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    expect(item).toBeDefined();
    expect(
      app.library.findSeasonsBySeries(item?.id ?? 0).map(({ seasonNumber, monitored }) => [seasonNumber, monitored]),
    ).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);

    // TMDB mapSeriesDetails ignores entries with missing or negative season_number instead of turning them into season 0.
    const database = createTestDatabase("cevarr-tmdb-specials-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const settings = createSettingsService(database.db, [
      { key: "metadata.tmdbApiKey", default: "fake-key", secret: true },
    ]);
    const tmdb = createTmdbClient({
      db: database.db,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
      fetch: (async (): Promise<Response> =>
        Response.json({
          id: 999,
          name: "Malformed Seasons",
          first_air_date: "2020-01-01",
          overview: "",
          poster_path: null,
          seasons: [
            { name: "Missing Number", overview: "", poster_path: null },
            { season_number: -1, name: "Negative", overview: "", poster_path: null },
            { season_number: 0, name: "", overview: "", poster_path: null },
            { season_number: 0, name: "Duplicate Specials", overview: "", poster_path: null },
            { season_number: 1, name: "Season 1", overview: "", poster_path: null },
            { season_number: 1, name: "Duplicate Season 1", overview: "", poster_path: null },
          ],
        })) as unknown as typeof globalThis.fetch,
    });
    const parsed = await tmdb.getSeries("999");
    expect(parsed.seasons.map(({ seasonNumber, title }) => [seasonNumber, title])).toEqual([
      [0, ""],
      [1, "Season 1"],
    ]);

    // Offline scan fallback skips season 0 so TVDB-numbered special files never invent permanent ghost specials.
    const library = createLibraryRepository(database.db);
    const offlineId = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Offline Show",
      sortTitle: "Offline Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "777",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    }).id;
    placeFiles({ db: database.db, library }, offlineId, {
      type: "series",
      year: 2020,
      files: [
        {
          path: "/media/tv/Offline Show/Specials/Offline.Show.S00E15.Bonus.mkv",
          relativePath: "Offline Show/Specials/Offline.Show.S00E15.Bonus.mkv",
          size: 100,
        },
        {
          path: "/media/tv/Offline Show/Season 01/Offline.Show.S01E01.mkv",
          relativePath: "Offline Show/Season 01/Offline.Show.S01E01.mkv",
          size: 200,
        },
      ],
    });
    expect(library.findSeasonsBySeries(offlineId).map(({ seasonNumber }) => seasonNumber)).toEqual([1]);
    expect(library.findEpisodesBySeries(offlineId).map(({ episodeNumber }) => episodeNumber)).toEqual([1]);
  });

  test("configure page falls back to Specials when season 0 has no title", async () => {
    const app = await bootTv(() => ({
      ...DEFAULT_SHOW,
      seasons: [
        { seasonNumber: 0, title: "", overview: "", posterPath: null },
        { seasonNumber: 1, title: "Season 1", overview: "", posterPath: null },
      ],
    }));

    const configure = await app.get("/tv/add/500/configure");
    expect(configure.status).toBe(200);
    expect(configure.html.match(/name="season-0-monitored"/gu)).toHaveLength(1);
    expect(configure.html).toContain("<strong>Specials</strong>");
    expect(configure.html).toContain('<span class="facts__label">Seasons</span><span class="facts__value">2</span>');
  });

  test("season packs with bonus S00Exx files and automatic search do not match specials by number alone, while manual search allows them", async () => {
    const app = await bootTv();
    const workspace = mkdtempSync(path.join(tmpdir(), "cevarr-specials-pack-"));
    directories.push(workspace);
    const rootDir = path.join(workspace, "tv");
    const sourceDir = path.join(workspace, "Doctor.Example.S01.1080p.WEB-DL");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "Doctor.Example.S01E01.1080p.WEB-DL.mkv"), "pilot-video");
    writeFileSync(path.join(sourceDir, "Doctor.Example.S00E01.Behind.The.Scenes.1080p.WEB-DL.mkv"), "bonus-video");
    const rootFolder = app.library.addRootFolder("tv", rootDir);

    await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", String(rootFolder.id)],
      ["qualityProfileId", ""],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected series");
    }

    // Importing a Season 1 pack with a bundled S00E01 extra keeps the extra unlinked under its own name.
    const importPipeline = createImportPipeline(app);
    const result = await importPipeline.importPath({
      itemId: item.id,
      sourcePath: sourceDir,
      releaseTitle: "Doctor.Example.S01.1080p.WEB-DL",
    });
    expect(result.files).toHaveLength(2);
    const storedPaths = app.db
      .query<{ relativePath: string; links: number }, [number]>(
        `SELECT mf.relative_path AS relativePath,
                (SELECT COUNT(*) FROM episode_files ef WHERE ef.media_file_id = mf.id) AS links
         FROM media_files mf WHERE mf.item_id = ? ORDER BY mf.relative_path`,
      )
      .all(item.id);
    expect(storedPaths).toContainEqual({
      relativePath: "Doctor Example/Doctor.Example.S00E01.Behind.The.Scenes.1080p.WEB-DL.mkv",
      links: 0,
    });
    expect(storedPaths.some((row) => row.relativePath.includes("Christmas Special"))).toBe(false);
    const wanted = createWanted({ db: app.db, settings: app.settings });
    expect(wanted.standings([item.id]).get(item.id)?.stopped).toBe(false);

    // Monitoring Specials still does not allow automatic search to grab an S00E01 release by number alone.
    const seasons = app.library.findSeasonsBySeries(item.id);
    const specialsSeason = seasons.find(({ seasonNumber }) => seasonNumber === 0);
    const seasonOne = seasons.find(({ seasonNumber }) => seasonNumber === 1);
    const episodes = app.library.findEpisodesBySeries(item.id);
    const specialOne = episodes.find(
      ({ seasonId, episodeNumber }) => seasonId === specialsSeason?.id && episodeNumber === 1,
    );
    const pilot = episodes.find(({ seasonId, episodeNumber }) => seasonId === seasonOne?.id && episodeNumber === 1);
    if (specialsSeason === undefined || specialOne === undefined || pilot === undefined) {
      throw new Error("expected specials and pilot");
    }
    await app.post(`/tv/${String(item.id)}/seasons/${String(specialsSeason.id)}/monitor`);
    const decision = testGrabDecision(app.db);
    const plan = decision.plan("tv", [fakeRelease("Doctor.Example.S00E01.Totally.Different.Making.Of.1080p.WEB-DL")]);
    expect(plan.grabs).toEqual([]);

    // Manual search on Specials or a special episode accepts S00Exx releases (including below-cutoff
    // releases when the special has no file), while manual search on regular S01E01 rejects S00E01.
    const specialSearch = decision.rank(
      item.id,
      [
        fakeRelease("Doctor.Example.S00E03.Christmas.Special.1080p.WEB-DL"),
        fakeRelease("Doctor.Example.S00E03.Christmas.Special.720p.WEB-DL"),
      ],
      { part: { field: "episode", id: specialOne.id } },
    );
    expect(specialSearch.map((entry) => entry.accepted)).toEqual([true, true]);

    const specialsSeasonSearch = decision.rank(
      item.id,
      [
        fakeRelease("Doctor.Example.S00E03.Christmas.Special.1080p.WEB-DL"),
        fakeRelease("Doctor.Example.S00E03.Christmas.Special.720p.WEB-DL"),
      ],
      { part: { field: "season", id: specialsSeason.id } },
    );
    expect(specialsSeasonSearch.map((entry) => entry.accepted)).toEqual([true, true]);

    const regularSearch = decision.rank(
      item.id,
      [fakeRelease("Doctor.Example.S00E01.Christmas.Special.1080p.WEB-DL")],
      { part: { field: "episode", id: pilot.id } },
    );
    expect(regularSearch[0]?.accepted).toBe(false);
    expect(regularSearch[0]?.refusal).toBe("otherItem");
  });

  test("monitoring a season while a metadata refresh is awaiting TMDB monitors newly fetched episodes", async () => {
    let show = DEFAULT_SHOW;
    let pauseNext = false;
    const paused = Promise.withResolvers<null>();
    const releaseFetch = Promise.withResolvers<null>();
    const app = await bootTv(
      () => show,
      async (seasonNumber) => {
        if (pauseNext && seasonNumber === 0) {
          pauseNext = false;
          paused.resolve(null);
          await releaseFetch.promise;
        }
      },
    );

    // Add series with both Specials and Season 1 initially unmonitored.
    await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-2-monitored", "on"],
    ]);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected series");
    }
    const seasons = app.library.findSeasonsBySeries(item.id);
    const specialsSeason = seasons.find(({ seasonNumber }) => seasonNumber === 0);
    const seasonOne = seasons.find(({ seasonNumber }) => seasonNumber === 1);
    if (specialsSeason === undefined || seasonOne === undefined) {
      throw new Error("expected seasons 0 and 1");
    }

    // TMDB now has a brand-new episode in both Specials and Season 1.
    show = {
      ...DEFAULT_SHOW,
      episodesBySeason: {
        ...DEFAULT_SHOW.episodesBySeason,
        0: [
          ...(DEFAULT_SHOW.episodesBySeason[0] === "404" ? [] : (DEFAULT_SHOW.episodesBySeason[0] ?? [])),
          {
            seasonNumber: 0,
            episodeNumber: 3,
            title: "Live Special",
            airDate: "2022-05-01",
            runtime: 60,
            overview: "",
            stillPath: "",
          },
        ],
        1: [
          ...(DEFAULT_SHOW.episodesBySeason[1] === "404" ? [] : (DEFAULT_SHOW.episodesBySeason[1] ?? [])),
          {
            seasonNumber: 1,
            episodeNumber: 2,
            title: "Second Episode",
            airDate: "2020-01-08",
            runtime: 45,
            overview: "",
            stillPath: "",
          },
        ],
      },
    };

    pauseNext = true;
    const refreshPromise = app.post(`/tv/${String(item.id)}/refresh`);
    await paused.promise;

    // While the refresh is awaiting TMDB, the admin monitors both Specials and Season 1.
    await app.post(`/tv/${String(item.id)}/seasons/${String(specialsSeason.id)}/monitor`);
    await app.post(`/tv/${String(item.id)}/seasons/${String(seasonOne.id)}/monitor`);
    releaseFetch.resolve(null);
    const refreshed = await refreshPromise;
    expect(refreshed.status).toBe(303);

    const updated = app.library.findEpisodesBySeries(item.id);
    expect(updated.find((episode) => episode.title === "Live Special")?.monitored).toBe(true);
    expect(updated.find((episode) => episode.title === "Second Episode")?.monitored).toBe(true);
  });

  test("episode link page skips number-only matching for S00Exx files and suggests by air date or title instead", async () => {
    const app = await bootTv();
    await app.post("/tv/add/500/configure", [
      ["title", "Doctor Example"],
      ["monitor", "true"],
      ["rootFolderId", ""],
      ["qualityProfileId", ""],
      ["season-1-monitored", "on"],
      ["season-2-monitored", "on"],
    ]);
    const [item] = app.library.findItems({ module: "tv", type: "series", limit: 10, offset: 0 }).items;
    if (item === undefined) {
      throw new Error("expected series");
    }
    const specialsSeason = app.library.findSeasonsBySeries(item.id).find(({ seasonNumber }) => seasonNumber === 0);
    const specialTwo = app.library
      .findEpisodesBySeries(item.id)
      .find(({ seasonId, episodeNumber }) => seasonId === specialsSeason?.id && episodeNumber === 2);
    if (specialTwo === undefined) {
      throw new Error("expected TMDB S00E02");
    }

    const suggestedIds = async (fileName: string): Promise<number[]> => {
      const fileId = app.addFile(item.id, fileName);
      app.db.run("UPDATE media_files SET episodes_by_hand = 1 WHERE id = ?", [fileId]);
      const page = await app.get(`/tv/${String(item.id)}/files/${String(fileId)}/episodes`);
      expect(page.status).toBe(200);
      const section = /<fieldset[^>]*data-suggested[^>]*>[\s\S]*?<\/fieldset>/u.exec(page.html)?.[0] ?? "";
      return [...section.matchAll(/name="episode" value="(?<id>\d+)"/gu)].map((match) => Number(match.groups?.id));
    };

    // TVDB S00E01 whose date or title belongs to TMDB S00E02 ("New Year Special", 2021-01-01).
    expect(await suggestedIds("Specials/Doctor.Example.S00E01.New.Year.Special.2021.01.01.mkv")).toEqual([
      specialTwo.id,
    ]);
    expect(await suggestedIds("Specials/Doctor.Example.S00E01.New.Year.Special.mkv")).toEqual([specialTwo.id]);
    // With only S00E01 and no matching date or title, nothing is suggested by number alone.
    expect(await suggestedIds("Specials/Doctor.Example.S00E01.mkv")).toEqual([]);
  });
});
