import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { LibraryModule } from "../../src/core/libraries";
import { createWanted } from "../../src/core/releases/wanted";
import { TmdbError } from "../../src/core/metadata/types";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { importInApp } from "../fixtures/old-app";
import type { FakeOldApp, ImportInApp } from "../fixtures/old-app";
import { scanInApp } from "../fixtures/scan";
import { startSonarr } from "../fixtures/sonarr";
import type { SonarrSeries } from "../fixtures/sonarr";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

/** What TMDB has: the air dates of each season; one without a day is not aired yet. */
type Seasons = readonly (readonly (string | null)[])[];

const TWO_SEASONS: Seasons = [
  ["2017-01-01", "2017-01-08"],
  ["2018-01-01", "2018-01-08"],
];

function tmdb(seasons: Seasons, isDown: boolean, specials: readonly (string | null)[] = []): MetadataProvider {
  return {
    getSeries: async (id: string) => {
      await Bun.sleep(1);
      if (isDown) {
        throw new Error("TMDB is down");
      }
      return {
        id,
        name: `Series ${id}`,
        firstAirDate: "2017-01-01",
        overview: "About it",
        posterPath: "/poster.jpg",
        originalLanguage: "en",
        titles: [],
        seasons: [
          ...(specials.length > 0 ? [{ seasonNumber: 0, title: "Specials", overview: "", posterPath: null }] : []),
          ...seasons.map((_, index) => ({
            seasonNumber: index + 1,
            title: `Season ${String(index + 1)}`,
            overview: "",
            posterPath: null,
          })),
        ],
      };
    },
    getSeasonEpisodes: async (_: string, seasonNumber: number) => {
      await Bun.sleep(1);
      const dates = seasonNumber === 0 ? specials : (seasons[seasonNumber - 1] ?? []);
      return dates.map((airDate, index) => ({
        seasonNumber,
        episodeNumber: index + 1,
        title: `Episode ${String(index + 1)}`,
        airDate,
        runtime: 50,
        overview: "",
        stillPath: null,
      }));
    },
    getSeriesExternalIds: async () => {
      await Bun.sleep(1);
      return { imdbId: null, tvdbId: null };
    },
    getList: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    getCollection: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    findById: async (_: string, id: string) => {
      await Bun.sleep(1);
      if (id === "404") {
        throw new TmdbError("No match", 404);
      }
      if (id === "500") {
        throw new TmdbError("TMDB is down", 502);
      }
      return { id: `9${id}`, title: "Found", year: 2017, type: "series", posterPath: null };
    },
  } as unknown as MetadataProvider;
}

interface World extends ImportInApp {
  readonly app: LibraryApp;
  readonly sonarr: FakeOldApp;
}

interface Options {
  readonly modules?: readonly string[];
  readonly seasons?: Seasons;
  readonly specials?: readonly (string | null)[];
  readonly isDown?: boolean;
}

function filesIn(all: readonly SonarrSeries[]): Record<string, string> {
  const names = all.flatMap(({ title, episodes = [] }) =>
    episodes.flatMap(({ file }) => (file === undefined ? [] : [[`${title}/${file}`, "video"] as const])),
  );
  return Object.fromEntries(names);
}

async function start(all: readonly SonarrSeries[], options: Options = {}): Promise<World> {
  const { modules = ["tv", "anime"], seasons = TWO_SEASONS, specials = [], isDown = false } = options;
  const app = await bootLibraryApp({ metadata: tmdb(seasons, isDown, specials), modules });
  const sonarr = startSonarr(all);
  cleanups.push(app.close, sonarr.stop);
  for (const module of modules as readonly LibraryModule[]) {
    const { root } = scanInApp(app, module, filesIn(all));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
    });
  }
  return { app, sonarr, ...importInApp(app, "sonarr", sonarr) };
}

interface Series {
  readonly module: string;
  readonly provider_id: string;
  readonly monitor: number;
}

function seriesIn({ db }: LibraryApp): Series[] {
  return db.query<Series, []>("SELECT module, provider_id, monitor FROM items ORDER BY provider_id").all();
}

/** The numbers of what is monitored: seasons as "S1", episodes of those as "1x02". */
function monitoredIn({ db }: LibraryApp): string[] {
  const seasons = db
    .query<{ name: string }, []>("SELECT 'S' || season_number AS name FROM seasons WHERE monitored = 1 ORDER BY 1")
    .all();
  const episodes = db
    .query<{ name: string }, []>(
      `SELECT s.season_number || 'x' || e.episode_number AS name FROM episodes e JOIN seasons s ON s.id = e.season_id
       WHERE e.monitored = 1 AND s.monitored = 1 ORDER BY 1`,
    )
    .all();
  return [...seasons, ...episodes].map(({ name }) => name);
}

/** The episodes of each file, by the name of the file. */
function linksIn({ db }: LibraryApp): Record<string, string | null> {
  const rows = db
    .query<{ path: string; held: string | null }, []>(
      `SELECT m.relative_path AS path, group_concat(s.season_number || 'x' || e.episode_number) AS held
       FROM media_files m LEFT JOIN episode_files f ON f.media_file_id = m.id
       LEFT JOIN episodes e ON e.id = f.episode_id LEFT JOIN seasons s ON s.id = e.season_id
       GROUP BY m.id ORDER BY m.path`,
    )
    .all();
  return Object.fromEntries(rows.map(({ path, held }) => [path.split("/").at(-1) ?? "", held]));
}

const DARK: SonarrSeries = {
  tmdbId: 1,
  title: "Dark",
  episodes: [
    { season: 1, number: 1, airDate: "2017-01-01", file: "Dark.S01E01.mkv" },
    { season: 1, number: 2, airDate: "2017-01-08" },
    { season: 2, number: 1, airDate: "2018-01-01" },
    { season: 2, number: 2, airDate: "2018-01-08" },
  ],
};

describe("importing from Sonarr", () => {
  test("takes a series with its files, quality, group and monitoring", async () => {
    const { app, sonarr, preview, run } = await start([DARK]);
    expect(await preview()).toContain("Import 1 title");
    expect(seriesIn(app)).toEqual([]);
    expect(await run()).toContain("Imported from Sonarr");
    expect(seriesIn(app)).toEqual([{ module: "tv", provider_id: "1", monitor: 1 }]);
    expect(linksIn(app)).toEqual({ "Dark.S01E01.mkv": "1x1" });
    expect(app.db.query("SELECT quality, release_group AS grp FROM media_files").all()).toEqual([
      { quality: "1080p REMUX", grp: "GRP" },
    ]);
    expect(monitoredIn(app)).toEqual(["S1", "S2", "1x1", "1x2", "2x1", "2x2"]);
    expect(sonarr.changes).toEqual([]);
  });

  test("monitors only what Sonarr does", async () => {
    const chosen = [
      { season: 1, number: 1, airDate: "2017-01-01", monitored: false },
      { season: 1, number: 2, airDate: "2017-01-08" },
      { season: 2, number: 1, airDate: "2018-01-01", monitored: false },
      { season: 2, number: 2, airDate: "2018-01-08", monitored: false },
    ];
    const { app, preview, run } = await start([{ ...DARK, offSeasons: [1, 2], episodes: chosen }]);
    await preview();
    await run();
    // Sonarr looks for a monitored episode of a season that is not.
    expect(monitoredIn(app)).toEqual(["S1", "1x2"]);
    // Season 2 is unmonitored, so all of its episodes are stored unmonitored too.
    expect(
      app.db
        .query<{ monitored: number }, []>(
          "SELECT e.monitored FROM episodes e JOIN seasons s ON s.id = e.season_id WHERE s.season_number = 2 ORDER BY e.episode_number",
        )
        .all(),
    ).toEqual([{ monitored: 0 }, { monitored: 0 }]);
  });

  test("keeps a series that is not monitored so", async () => {
    const { app, preview, run } = await start([{ ...DARK, monitored: false }]);
    await preview();
    await run();
    expect(seriesIn(app)).toMatchObject([{ monitor: 0 }]);
  });

  test.each([
    ["all", ["S1", "S2"]],
    ["none", ["S1"]],
  ] as const)("a season Sonarr does not have yet, when it takes %s new ones", async (monitorNewItems, seasons) => {
    const episodes = (DARK.episodes ?? []).filter(({ season }) => season === 1);
    const { app, preview, run } = await start([{ ...DARK, monitorNewItems, episodes }], {
      seasons: [["2017-01-01", "2017-01-08", "2017-01-15", "2999-01-01"], [null]],
    });
    await preview();
    await run();
    const monitored = monitoredIn(app);
    expect(monitored.filter((name) => name.startsWith("S"))).toEqual([...seasons]);
    // One that aired and is not known to Sonarr is not looked for; one to come is.
    expect(monitored).not.toContain("1x3");
    expect(monitored).toContain("1x4");
  });

  test("goes by the episodes of Sonarr, not by the names of the files", async () => {
    // TheTVDB has as one season what TMDB has as two.
    const { app, preview, run } = await start([
      {
        ...DARK,
        episodes: [
          { season: 1, number: 1, airDate: "2017-01-01", file: "pilot.mkv" },
          { season: 1, number: 2, airDate: "2017-01-08", file: "Dark.S02E02.mkv" },
          { season: 1, number: 3, airDate: "2018-01-01", file: "Dark.S01E03-E04.mkv" },
          { season: 1, number: 4, airDate: "2018-01-08", file: "Dark.S01E03-E04.mkv", monitored: false },
        ],
      },
    ]);
    await preview();
    await run();
    expect(linksIn(app)).toEqual({ "pilot.mkv": "1x1", "Dark.S02E02.mkv": "1x2", "Dark.S01E03-E04.mkv": "2x1,2x2" });
    expect(monitoredIn(app)).toEqual(["S1", "S2", "1x1", "1x2", "2x1"]);
    const itemId = app.library.findItemByProvider("tmdb", "1", "series")?.id ?? 0;
    const { html } = await app.get(`/tv/${String(itemId)}`);
    expect(html).not.toContain("Link to episodes");
  });

  test("sets the files of specials aside", async () => {
    const episodes = [...(DARK.episodes ?? []), { season: 0, number: 1, file: "Dark.S00E01.mkv" }];
    const { app, preview, run } = await start([{ ...DARK, episodes }]);
    await preview();
    await run();
    expect(linksIn(app)).toEqual({ "Dark.S00E01.mkv": null, "Dark.S01E01.mkv": "1x1" });
    expect(app.db.query("SELECT episodes_by_hand AS aside FROM media_files ORDER BY path").all()).toEqual([
      { aside: 1 },
      { aside: 0 },
    ]);
    const { html } = await app.get("/wanted");
    expect(html).toContain("Episode 2");
  });

  test("leaves TMDB specials unmonitored even when Sonarr monitors season 0", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const complete: SonarrSeries = {
      tmdbId: 1,
      title: "Dark",
      episodes: [
        { season: 0, number: 1, airDate: "2017-12-25", monitored: true },
        { season: 1, number: 1, airDate: "2017-01-01", file: "Dark.S01E01.mkv" },
        { season: 1, number: 2, airDate: "2017-01-08", file: "Dark.S01E02.mkv" },
        { season: 2, number: 1, airDate: "2018-01-01", file: "Dark.S02E01.mkv" },
        { season: 2, number: 2, airDate: "2018-01-08", file: "Dark.S02E02.mkv" },
      ],
    };
    const { app, preview, run } = await start([complete], {
      specials: ["2017-12-25", today, null, "2999-01-01"],
    });
    await preview();
    await run();
    const itemId = app.library.findItemByProvider("tmdb", "1", "series")?.id ?? 0;
    expect(
      app.library.findSeasonsBySeries(itemId).map(({ seasonNumber, monitored }) => [seasonNumber, monitored]),
    ).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);
    expect(monitoredIn(app)).toEqual(["S1", "S2", "1x1", "1x2", "2x1", "2x2"]);
    expect(createWanted({ db: app.db, settings: app.settings }).standings([itemId]).get(itemId)).toEqual({
      status: "available",
      missing: 0,
      stopped: false,
    });
  });

  test("leaves the monitoring of a series that is there as it is", async () => {
    const { app, preview, run } = await start([DARK]);
    const itemId = app.addSeries("Dark", false);
    app.db.run("UPDATE items SET provider_id = '1' WHERE id = ?", [itemId]);
    expect(await preview()).toContain("Add file");
    await run();
    expect(seriesIn(app)).toEqual([{ module: "tv", provider_id: "1", monitor: 0 }]);
    expect(linksIn(app)).toEqual({ "Dark.S01E01.mkv": "1x1" });
    expect(await preview()).toContain("There already");
  });

  test("does not monitor a series whose episodes TMDB did not give", async () => {
    const { app, preview, run } = await start([DARK], { isDown: true });
    await preview();
    expect(await run()).toContain("Its episodes could not be fetched from TMDB, so it is not monitored.");
    expect(seriesIn(app)).toMatchObject([{ monitor: 0 }]);
    expect(linksIn(app)).toEqual({ "Dark.S01E01.mkv": "1x1" });
  });
});

describe("the library of a series from Sonarr", () => {
  const SHOW: SonarrSeries = { tmdbId: 2, title: "Frieren", type: "anime" };

  test("is Anime for one of that type", async () => {
    const { app, preview, run } = await start([DARK, SHOW]);
    const html = await preview();
    expect(html).toContain('name="root1"');
    expect(html).toContain("(TV)");
    expect(html).toContain("(Anime)");
    await run();
    expect(seriesIn(app).map(({ module }) => module)).toEqual(["tv", "anime"]);
  });

  test("is TV while Anime is off", async () => {
    const { app, preview, run } = await start([SHOW], { modules: ["tv"] });
    await preview();
    await run();
    expect(seriesIn(app).map(({ module }) => module)).toEqual(["tv"]);
  });

  test("leaves the others out while TV is off", async () => {
    const { app, preview, run } = await start([DARK, SHOW], { modules: ["anime"] });
    const html = await preview();
    expect(html).toContain("It is no anime, and the TV module is off.");
    expect(html).not.toContain('name="root1"');
    await run();
    expect(seriesIn(app).map(({ module }) => module)).toEqual(["anime"]);
  });
});

describe("a series without a TMDB number", () => {
  test("is found by the one of TheTVDB", async () => {
    const { app, preview, run } = await start([{ ...DARK, tmdbId: 0, tvdbId: 55 }]);
    await preview();
    await run();
    expect(seriesIn(app)).toMatchObject([{ provider_id: "955" }]);
  });

  test("is left out when TMDB has none", async () => {
    const { preview } = await start([
      { title: "Lost", tvdbId: 404 },
      { title: "Down", tvdbId: 500 },
      { title: "None" },
    ]);
    const html = await preview();
    expect(html).toContain("TMDB does not know its TheTVDB number.");
    expect(html).toContain("TMDB could not be asked for it.");
    expect(html).toContain("It has no TMDB number.");
  });

  test("is left out when another has the same", async () => {
    const { app, preview, run } = await start([DARK, { tmdbId: 1, title: "Dark again" }]);
    expect(await preview()).toContain("It has the same TMDB number as &quot;Dark&quot;.");
    await run();
    expect(seriesIn(app)).toHaveLength(1);
  });
});
