import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isRenameCurrent } from "../../src/core/library/rename";
import { removeItem } from "../../src/core/library/removal";
import { restoreRecycled } from "../../src/core/library/restore-recycled";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import { importInApp } from "../fixtures/old-app";
import { startRadarr } from "../fixtures/radarr";
import { scanInApp } from "../fixtures/scan";
import { startSonarr } from "../fixtures/sonarr";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

const ADD_MOVIE_FORM = [
  ["title", "Memento"],
  ["year", "2000"],
  ["monitor", "false"],
  ["rootFolderId", ""],
  ["qualityProfileId", ""],
] as const;

const ADD_SERIES_FORM = [
  ["title", "Frieren"],
  ["year", "2023"],
  ["monitor", "false"],
  ["rootFolderId", ""],
  ["qualityProfileId", ""],
] as const;

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** TMDB where both a movie and a series share number 77. */
function fakeTmdb(): void {
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      // eslint-disable-next-line eslint/require-await -- stands in for fetch
      async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url = urlOf(input);
        if (url.includes("/tv/77/season/")) {
          return Response.json({ episodes: [] });
        }
        if (url.includes("/tv/77")) {
          return Response.json({
            id: 77,
            name: "Frieren",
            first_air_date: "2023-09-29",
            overview: "",
            seasons: [],
          });
        }
        return Response.json({ id: 77, title: "Memento", release_date: "2000-10-11", overview: "", runtime: 113 });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    network.mockRestore();
  });
}

function fakeTakeOverMetadata(): MetadataProvider {
  return {
    getMovie: async (id: string) => {
      await Bun.sleep(1);
      return {
        id,
        title: `Movie ${id}`,
        year: 2000,
        overview: "",
        posterPath: null,
        releaseDate: "2000-01-05",
        runtime: 100,
        studio: "",
        certification: "",
        originalLanguage: "en",
        titles: [],
      };
    },
    getSeries: async (id: string) => {
      await Bun.sleep(1);
      return {
        id,
        name: `Series ${id}`,
        firstAirDate: "2017-01-01",
        overview: "",
        posterPath: null,
        originalLanguage: "en",
        titles: [],
        seasons: [{ seasonNumber: 1, title: "Season 1", overview: "", posterPath: null }],
      };
    },
    getSeasonEpisodes: async () => {
      await Bun.sleep(1);
      return [
        { seasonNumber: 1, episodeNumber: 1, title: "Pilot", airDate: "2017-01-01", overview: "", stillPath: null },
      ];
    },
  } as unknown as MetadataProvider;
}

test.each([
  ["tv", "movie-first"],
  ["tv", "series-first"],
  ["anime", "movie-first"],
  ["anime", "series-first"],
] as const)("movie and %s series with TMDB number 77 can both be added (%s)", async (seriesModule, order) => {
  fakeTmdb();
  const { db, settings, library, get, post, close } = await bootLibraryApp({
    modules: ["movies", seriesModule],
  });
  cleanups.push(close);
  settings.set("metadata.tmdbApiKey", "test-key");

  const addMovie = async (): Promise<void> => {
    const page = await get("/movies/add/77/configure");
    expect(page.status).toBe(200);
    const created = await post("/movies/add/77/configure", ADD_MOVIE_FORM);
    expect(created.status).toBe(303);
  };
  const addSeries = async (): Promise<void> => {
    const page = await get(`/${seriesModule}/add/77/configure`);
    expect(page.status).toBe(200);
    const created = await post(`/${seriesModule}/add/77/configure`, ADD_SERIES_FORM);
    expect(created.status).toBe(303);
  };

  if (order === "movie-first") {
    await addMovie();
    await addSeries();
  } else {
    await addSeries();
    await addMovie();
  }

  expect(library.findItemByProvider("tmdb", "77", "movie")).toMatchObject({ module: "movies", type: "movie" });
  expect(library.findItemByProvider("tmdb", "77", "series")).toMatchObject({ module: seriesModule, type: "series" });
  expect(db.query("SELECT COUNT(*) FROM movies").values()).toEqual([[1]]);
  expect(db.query("SELECT COUNT(*) FROM series").values()).toEqual([[1]]);
});

test("Radarr and Sonarr take-over both keep a title with TMDB number 1", async () => {
  const app = await bootLibraryApp({ metadata: fakeTakeOverMetadata(), modules: ["movies", "tv"] });
  const radarr = startRadarr([
    { tmdbId: 1, title: "Heat", path: "/movies/Heat", file: ["/movies/Heat/Heat.mkv", "Bluray-1080p", "GRP"] },
  ]);
  const sonarr = startSonarr([
    { tmdbId: 1, title: "Dark", episodes: [{ season: 1, number: 1, file: "Dark.S01E01.mkv" }] },
  ]);
  const movieScan = scanInApp(app, "movies", { "Heat/Heat.mkv": "movie-bytes" });
  const tvScan = scanInApp(app, "tv", { "Dark/Dark.S01E01.mkv": "tv-bytes" });
  cleanups.push(app.close, radarr.stop, sonarr.stop, () => {
    rmSync(movieScan.root, { recursive: true, force: true });
    rmSync(tvScan.root, { recursive: true, force: true });
  });

  const radarrImport = importInApp(app, "radarr", radarr);
  await radarrImport.preview();
  await radarrImport.run();

  const sonarrImport = importInApp(app, "sonarr", sonarr);
  await sonarrImport.preview();
  await sonarrImport.run();

  expect(app.library.findItemByProvider("tmdb", "1", "movie")).toMatchObject({ module: "movies", type: "movie" });
  expect(app.library.findItemByProvider("tmdb", "1", "series")).toMatchObject({ module: "tv", type: "series" });
});

test("undo brings back the deleted movie when a series shares TMDB number 77", async () => {
  const app = await bootLibraryApp({ modules: ["movies", "tv"] });
  cleanups.push(app.close);
  const movieId = app.addMovie("Memento");
  const seriesId = app.addSeries("Frieren");
  app.db.run("UPDATE items SET provider_id = '77' WHERE id IN (?, ?)", [movieId, seriesId]);

  const deleted = await app.post(`/movies/${String(movieId)}/delete`, []);
  expect(deleted.status).toBe(303);
  const token = /%2Fundo%2F(?<id>[\w-]+)|\/undo\/(?<plain>[\w-]+)/u.exec(
    deleted.headers.getSetCookie().join(";"),
  )?.groups;
  const undoId = token?.id ?? token?.plain ?? "";
  expect(undoId).not.toBe("");
  expect(flashOf(deleted)).toContain("Memento");
  expect(app.library.findItemByProvider("tmdb", "77", "movie")).toBeNull();
  expect(app.library.findItemByProvider("tmdb", "77", "series")?.id).toBe(seriesId);

  const undone = await app.post(`/undo/${undoId}`, []);
  expect(undone.status).toBe(303);
  expect(app.library.findItemByProvider("tmdb", "77", "movie")?.title).toBe("Memento");
  expect(app.library.findItemByProvider("tmdb", "77", "series")?.id).toBe(seriesId);
});

test("recycle restore brings back the deleted movie and its file when a series shares TMDB number 77", async () => {
  const app = await bootLibraryApp({ modules: ["movies", "tv"] });
  cleanups.push(app.close);
  const { root, folderId } = scanInApp(app, "movies", {});
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const movieFile = path.join(root, "Memento.mkv");
  writeFileSync(movieFile, "movie-data");
  const movieId = app.addMovie("Memento");
  const seriesId = app.addSeries("Frieren");
  app.db.run("UPDATE items SET provider_id = '77', root_folder_id = ? WHERE id = ?", [folderId, movieId]);
  app.db.run("UPDATE items SET provider_id = '77' WHERE id = ?", [seriesId]);
  app.db.run(
    "INSERT INTO media_files (item_id, path, relative_path, imported_at) VALUES (?, ?, 'Memento.mkv', '2026-01-01')",
    [movieId, movieFile],
  );

  const removed = await removeItem(
    { db: app.db, library: app.library, downloadsService: app.downloadsService, settings: app.settings },
    { module: "movies", itemId: movieId, deleteFiles: true },
  );
  expect(removed?.recycledId).not.toBeNull();
  expect(existsSync(movieFile)).toBe(false);
  expect(app.library.findItemByProvider("tmdb", "77", "series")?.id).toBe(seriesId);

  const recorded: string[] = [];
  restoreRecycled({ db: app.db, settings: app.settings }, removed?.recycledId ?? 0, (entry) => {
    recorded.push(entry.title);
  });
  expect(recorded).toEqual(["Memento"]);
  expect(existsSync(movieFile)).toBe(true);
  expect(readFileSync(movieFile, "utf8")).toBe("movie-data");
  expect(app.library.findItemByProvider("tmdb", "77", "movie")?.title).toBe("Memento");
  expect(app.library.findItemByProvider("tmdb", "77", "series")?.id).toBe(seriesId);
});

test("isRenameCurrent rejects a reused item id in another module with the same TMDB number", async () => {
  const app = await bootLibraryApp({ modules: ["movies", "tv"] });
  cleanups.push(app.close);
  const seriesId = app.addSeries("Frieren");
  app.db.run("UPDATE items SET provider_id = '77' WHERE id = ?", [seriesId]);

  expect(
    isRenameCurrent(app.db, { itemId: seriesId, module: "movies", providerId: "77", title: "Memento", parts: [] }),
  ).toBe(false);
  expect(
    isRenameCurrent(app.db, { itemId: seriesId, module: "tv", providerId: "77", title: "Frieren", parts: [] }),
  ).toBe(true);
});
