import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Tmdb {
  /** Movie titles with their years; a title is its own number. */
  readonly movies?: Readonly<Record<string, number>>;
  readonly series?: Readonly<Record<string, number>>;
  /** What is asked for, in order. */
  readonly asked: string[];
  /** Set to refuse every request. */
  down?: boolean;
  seasonsDown?: boolean;
  /** The most searches that were open at once. */
  atOnce: number;
}

function hits(titles: Tmdb["movies"], query: string): [string, number][] {
  return Object.entries(titles ?? {}).filter(([title]) => title.startsWith(query));
}

function tmdb(world: Tmdb): MetadataProvider {
  let open = 0;
  const ask = async (question: string): Promise<void> => {
    world.asked.push(question);
    open += 1;
    world.atOnce = Math.max(world.atOnce, open);
    await Bun.sleep(1);
    open -= 1;
    if (world.down === true) {
      throw new Error("TMDB is down");
    }
  };
  return {
    searchMovies: async (query) => {
      await ask(query);
      return hits(world.movies, query).map(([title, year]) => ({
        id: title,
        title,
        year,
        overview: "",
        posterPath: null,
      }));
    },
    searchSeries: async (query) => {
      await ask(query);
      return hits(world.series, query).map(([name, year]) => ({
        id: name,
        name,
        firstAirDate: `${String(year)}-01-05`,
        overview: "",
        posterPath: null,
      }));
    },
    getMovie: async (id) => {
      await ask(`movie ${id}`);
      return {
        id,
        title: id,
        year: world.movies?.[id] ?? null,
        overview: `About ${id}`,
        posterPath: "/poster.jpg",
        releaseDate: null,
        runtime: 100,
        studio: "",
        certification: "",
        originalLanguage: "en",
        titles: [],
      };
    },
    getSeries: async (id) => {
      await ask(`series ${id}`);
      return {
        id,
        name: id,
        firstAirDate: "2017-12-01",
        overview: `About ${id}`,
        posterPath: "/poster.jpg",
        originalLanguage: "de",
        titles: [],
        seasons: [{ seasonNumber: 1, title: "Season 1", overview: "", posterPath: null }],
      };
    },
    getSeasonEpisodes: async () => {
      if (world.seasonsDown === true) {
        throw new Error("TMDB is down");
      }
      return [1, 2, 3].map((episodeNumber) => ({
        seasonNumber: 1,
        episodeNumber,
        title: `Secret ${String(episodeNumber)}`,
        airDate: "2017-12-01",
        overview: "",
        stillPath: null,
        runtime: 50,
      }));
    },
    findById: async (): Promise<never> => {
      throw new Error("not asked");
    },
    getSeriesExternalIds: async () => ({ tvdbId: null, imdbId: null }),
    getMovieExternalIds: async () => ({ imdbId: null }),
  };
}

interface Scan {
  readonly app: LibraryApp;
  readonly root: string;
  readonly folderId: number;
  readonly start: (monitor?: boolean) => Promise<string>;
  /** The session page once nothing runs any more. */
  readonly settled: (session: string) => Promise<string>;
}

async function boot(module: "movies" | "tv", world: Tmdb, files: readonly string[]): Promise<Scan> {
  const app = await bootLibraryApp({ metadata: tmdb(world) });
  apps.push(app);
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-scan-app-"));
  roots.push(root);
  for (const name of files) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), "video");
  }
  const { id: folderId } = app.library.addRootFolder(module, root);
  return {
    app,
    root,
    folderId,
    start: async (monitor = true): Promise<string> => {
      const response = await app.post("/scan/start", [
        ["module", module],
        ["rootFolderId", String(folderId)],
        ...(monitor ? ([["monitor", "on"]] as const) : []),
      ]);
      expect(response.status).toBe(303);
      return response.headers.get("location") ?? "";
    },
    settled: async (session): Promise<string> => {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- looks until the scan rests
        const { html } = await app.get(session);
        if (!html.includes("data-scan-running")) {
          return html;
        }
        // eslint-disable-next-line no-await-in-loop -- as above
        await Bun.sleep(2);
      }
    },
  };
}

function tmdbWith(titles: Pick<Tmdb, "movies" | "series">): Tmdb {
  return { ...titles, asked: [], atOnce: 0 };
}

describe("a library scan", () => {
  test("takes a large folder in with one press for the sure ones", async () => {
    const names = Array.from({ length: 60 }, (_, index) => `Movie ${String(index + 100)}`);
    const asks = tmdbWith({ movies: Object.fromEntries(names.map((name) => [name, 1999])) });
    const { app, start, settled } = await boot("movies", asks, [
      ...names.map((name) => `${name} (1999)/${name}.1999.1080p.BluRay.x264-GRP.mkv`),
      "Movie 100 (1999)/Trailers/teaser.mkv",
      "Movie 100 (1999)/Movie 100-trailer.mkv",
      "Movie 1 (1987).mkv",
      "Unheard Of (2001).mkv",
    ]);

    const session = await start();
    const running = await app.get(session);
    expect(running.html).toContain('role="progressbar"');
    const page = await settled(session);

    expect(asks.atOnce).toBeLessThanOrEqual(4);
    expect(page).toContain("Confirm 60 sure matches");
    expect(page).toContain("62 pending");
    expect(page).toContain("No match");
    // What needs a look comes first.
    expect(page.indexOf("Movie 1 (1987).mkv")).toBeLessThan(page.indexOf("Movie 100 (1999)/"));

    const confirmed = await app.post(`${session}/confirm-sure`);
    expect(confirmed.headers.get("location")).toBe(session);
    expect(await settled(session)).toContain("2 pending · 60 confirmed");
    const item = app.library.findItemByProvider("tmdb", "Movie 100");
    expect(item).toMatchObject({ overview: "About Movie 100", monitor: true, module: "movies" });
    expect(app.releases.findItemQualityProfile(item?.id ?? 0)).not.toBeNull();
    expect(
      app.db
        .query("SELECT quality, codec, release_group, language FROM media_files WHERE item_id = ?")
        .all(item?.id ?? 0),
    ).toEqual([{ quality: "1080p BluRay", codec: "H.264", release_group: "GRP", language: "" }]);

    // The next scan is about what is new.
    asks.asked.length = 0;
    const again = await settled(await start());
    expect(asks.asked.filter((query) => query !== "Movie 1")).toEqual(["Unheard Of", "Unheard Of"]);
    expect(again).toContain("60 titles");
  });

  test("gives a series its details and links each file", async () => {
    const { app, start, settled } = await boot("tv", tmdbWith({ series: { Dark: 2017 } }), [
      "Dark/Season 01/Dark - S01E01-E02 - Secrets.mkv",
      "Dark/Season 01/Dark - S01E03 - Past.mkv",
      "Dark/Season 01/Dark - S01E09 - Unknown.mkv",
    ]);
    const session = await start(false);
    expect(await settled(session)).toContain("3 files");
    const [{ id } = { id: 0 }] = app.db.query<{ id: number }, []>("SELECT id FROM scan_results").all();

    const response = await app.post(`${session}/results/${String(id)}/confirm`);

    expect(flashOf(response)).toContain("added with 3 files");
    const item = app.library.findItemByProvider("tmdb", "Dark");
    expect(item).toMatchObject({ overview: "About Dark", monitor: false, originalLanguage: "de" });
    expect(
      app.db
        .query(
          `SELECT e.title, substr(m.relative_path, 23, 10) AS file FROM episodes e
           LEFT JOIN episode_files f ON f.episode_id = e.id LEFT JOIN media_files m ON m.id = f.media_file_id
           ORDER BY e.episode_number`,
        )
        .values(),
    ).toEqual([
      ["Secret 1", "S01E01-E02"],
      ["Secret 2", "S01E01-E02"],
      ["Secret 3", "S01E03 - P"],
    ]);
    expect(app.db.query("SELECT COUNT(*) FROM media_files").values()).toEqual([[3]]);
  });

  test("keeps the files when the details cannot be fetched", async () => {
    const asks = tmdbWith({ series: { Dark: 2017 } });
    const { app, start, settled } = await boot("tv", asks, ["Dark/Dark.S01E01.mkv"]);
    const session = await start();
    await settled(session);
    asks.down = true;

    await app.post(`${session}/confirm-sure`);

    expect(await settled(session)).toContain("1 confirmed");
    expect(app.db.query("SELECT COUNT(*) FROM episode_files").values()).toEqual([[1]]);
  });

  test("names the episodes itself when only the seasons cannot be fetched", async () => {
    const asks = tmdbWith({ series: { Dark: 2017 } });
    asks.seasonsDown = true;
    const { app, start, settled } = await boot("tv", asks, ["Dark/Dark.S01E01.mkv"]);
    const session = await start();
    await settled(session);

    await app.post(`${session}/confirm-sure`);

    expect(await settled(session)).toContain("1 confirmed");
    expect(app.db.query("SELECT COUNT(*) FROM episode_files").values()).toEqual([[1]]);
  });

  test("stops while TMDB is away and goes on from there", async () => {
    const names = Array.from({ length: 30 }, (_, index) => `Movie ${String(index + 100)}`);
    const asks = tmdbWith({ movies: Object.fromEntries(names.map((name) => [name, 1999])) });
    asks.down = true;
    const { app, start, settled } = await boot(
      "movies",
      asks,
      names.map((name) => `${name} (1999).mkv`),
    );

    const session = await start();
    const page = await settled(session);
    expect(page).toContain("Some titles were not looked up. TMDB could not be reached.");
    expect(page).toContain("Continue the scan");
    expect(asks.asked.length).toBeLessThan(15);

    asks.down = false;
    await app.post(`${session}/execute`);
    const done = await settled(session);
    expect(done).toContain("30 pending");
    expect(done).not.toContain("Continue the scan");
  });

  test("a scan cut off by a restart goes on without asking twice", async () => {
    const asks = tmdbWith({ movies: { Heat: 1995, Up: 2009 } });
    const { app, root, settled } = await boot("movies", asks, ["Heat (1995).mkv", "Up (2009).mkv"]);
    const id = app.insert("scan_sessions", {
      root_folder: root,
      module: "movies",
      status: "in_progress",
      created_at: "2026-01-01T00:00:00.000Z",
    });
    app.insert("scan_results", {
      session_id: id,
      file_path: path.join(root, "Heat (1995).mkv"),
      relative_path: "Heat (1995).mkv",
      created_at: "2026-01-01T00:00:00.000Z",
    });
    const session = `/scan/${String(id)}`;
    expect(await settled(session)).toContain("This scan stopped before every title was looked up.");

    await app.post(`${session}/execute`);

    expect(await settled(session)).toContain("2 pending");
    expect(asks.asked).toEqual(["Up"]);
  });

  test("says why a sure match was not added", async () => {
    const { app, start, settled } = await boot("movies", tmdbWith({ movies: { Heat: 1995 } }), ["Heat (1995).mkv"]);
    const session = await start();
    await settled(session);
    app.db.run("UPDATE items SET provider_id = 'Heat' WHERE id = ?", [app.addSeries("Heat")]);

    await app.post(`${session}/confirm-sure`);

    const page = await settled(session);
    expect(page).toContain("1 title was not added");
    expect(page).toContain("has the same TMDB number");
    expect(page).toContain("1 pending");
  });

  test("a folder that is gone is said to be", async () => {
    const { root, start, settled } = await boot("movies", tmdbWith({}), []);
    rmSync(root, { recursive: true });

    expect(await settled(await start())).toContain("The folder could not be read.");
  });

  test("an empty folder and a library that is off", async () => {
    const { app, folderId, start, settled } = await boot("movies", tmdbWith({}), []);
    expect(await settled(await start())).toContain("There are no videos in this folder.");

    const refused = await app.post("/scan/start", [
      ["module", "anime"],
      ["rootFolderId", String(folderId)],
    ]);
    expect(refused.status).toBe(400);
  });

  test("a result is reached through its own session only", async () => {
    const { app, start, settled } = await boot("movies", tmdbWith({ movies: { Heat: 1995 } }), ["Heat (1995).mkv"]);
    const session = await start();
    await settled(session);
    const [{ id } = { id: 0 }] = app.db.query<{ id: number }, []>("SELECT id FROM scan_results").all();

    const elsewhere = await app.post(`/scan/999/results/${String(id)}/skip`);
    expect(elsewhere.status).toBe(404);
    await app.post(`${session}/results/${String(id)}/skip`);
    expect(await settled(session)).toContain("1 skipped");
  });
});
