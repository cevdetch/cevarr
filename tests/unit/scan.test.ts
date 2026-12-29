import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { runMigrations } from "../../src/core/migrations";
import { loadCoreMigrations } from "../fixtures/migrations";
import { createTestDatabase } from "../fixtures/database";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createScanService } from "../../src/core/library/scan";
import type { MetadataProvider, MovieSearchResult, SeriesSearchResult } from "../../src/core/metadata/types";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-scan-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

function makeLogger(): {
  debug: (message: string, fields?: Record<string, unknown>) => void;
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
} {
  return {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
}

function makeMetadata(results: {
  readonly movies: readonly {
    readonly id: string;
    readonly title: string;
    readonly year: number | null;
  }[];
  readonly series: readonly {
    readonly id: string;
    readonly name: string;
    readonly firstAirDate: string | null;
  }[];
}): MetadataProvider {
  const provider: MetadataProvider = {
    searchMovies: async (query): Promise<MovieSearchResult[]> => {
      const match = results.movies.find(
        (m) =>
          m.title.toLowerCase().includes(query.toLowerCase()) || query.toLowerCase().includes(m.title.toLowerCase()),
      );
      return match === undefined
        ? []
        : [{ id: match.id, title: match.title, year: match.year, overview: "", posterPath: null }];
    },
    getMovie: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    searchSeries: async (query): Promise<SeriesSearchResult[]> => {
      const match = results.series.find(
        (s) => s.name.toLowerCase().includes(query.toLowerCase()) || query.toLowerCase().includes(s.name.toLowerCase()),
      );
      return match === undefined
        ? []
        : [
            {
              id: match.id,
              name: match.name,
              firstAirDate: match.firstAirDate,
              overview: "",
              posterPath: null,
            },
          ];
    },
    getSeries: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    findById: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    getSeasonEpisodes: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    getSeriesExternalIds: async (): Promise<never> => {
      throw new Error("not implemented");
    },
    getMovieExternalIds: async (): Promise<never> => {
      throw new Error("not implemented");
    },
  };
  return provider;
}

function writeFile(filePath: string, content: string): void {
  const dir = filePath.slice(0, filePath.lastIndexOf("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, content);
}

function makeMediaTree(root: string, kind: "movies" | "tv"): void {
  if (kind === "movies") {
    writeFile(`${root}/The Matrix (1999).mkv`, "movie data");
    writeFile(`${root}/Inception (2010).mp4`, "movie data");
  } else {
    mkdirSync(`${root}/The Show`, { recursive: true });
    writeFile(`${root}/The Show/The Show - S01E01 - Pilot.mkv`, "tv data");
    writeFile(`${root}/The Show/The Show - S01E02 - Episode Two.mkv`, "tv data");
    writeFile(`${root}/The Show/The Show - S02E01 - Season Premiere.mkv`, "tv data");
  }
}

function countItems(db: Database, providerId: string): number {
  return (
    db.prepare("SELECT COUNT(*) AS c FROM items WHERE provider_id = ?").get(providerId) as {
      c: number;
    }
  ).c;
}

function countMediaFiles(db: Database, itemId: number): number {
  return (
    db.prepare("SELECT COUNT(*) AS c FROM media_files WHERE item_id = ?").get(itemId) as {
      c: number;
    }
  ).c;
}

describe("scan service", () => {
  test("movies: matches movies + items + files", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-movies-${Date.now()}`;
    makeMediaTree(root, "movies");
    const rootFolder = library.addRootFolder("movies", root);
    const metadata = makeMetadata({
      movies: [
        { id: "278", title: "The Matrix", year: 1999 },
        { id: "78", title: "Inception", year: 2010 },
      ],
      series: [],
    });

    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "movies" });
    expect(scanService.getSession(sessionId)).not.toBeNull();

    await scanService.executeScan(sessionId);
    const results = scanService.listResults(sessionId);
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.status).toBe("pending");
      expect(result.files).toHaveLength(1);
    }

    const matrix = results.find((r) => r.matchedTitle === "The Matrix");
    if (matrix === undefined) {
      throw new Error("The Matrix not matched");
    }
    expect(matrix.matchedYear).toBe(1999);
    expect(matrix.matchedProviderId).toBe("278");
    expect(matrix.confidence).toBeGreaterThanOrEqual(50);

    scanService.confirmResult({
      resultId: matrix.id,
      matchedProviderId: matrix.matchedProviderId,
      matchedTitle: matrix.matchedTitle,
      matchedYear: matrix.matchedYear,
      matchedType: "movie",
    });

    const confirmed = scanService.listResults(sessionId).find((r) => r.id === matrix.id);
    expect(confirmed?.status).toBe("confirmed");

    const item = library.findItemByProvider("tmdb", "278");
    if (item === null) {
      throw new Error("item not found");
    }
    expect(item.module).toBe("movies");
    expect(item.type).toBe("movie");
    expect(item.rootFolderId).toBe(rootFolder.id);

    expect(countMediaFiles(db, item.id)).toBe(1);

    rmSync(root, { recursive: true, force: true });
  });

  test("tv: matches series/seasons/episodes", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-tv-${Date.now()}`;
    makeMediaTree(root, "tv");
    const rootFolder = library.addRootFolder("tv", root);
    const metadata = makeMetadata({
      movies: [],
      series: [{ id: "1399", name: "The Show", firstAirDate: "2020-01-01" }],
    });

    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "tv" });

    await scanService.executeScan(sessionId);
    const results = scanService.listResults(sessionId);
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result.status).toBe("pending");
      expect(result.matchedType).toBe("series");
      expect(result.matchedTitle).toBe("The Show");
      expect(result.matchedProviderId).toBe("1399");
      expect(result.files).toHaveLength(1);
    }

    const [firstFile] = results;
    if (firstFile === undefined) {
      throw new Error("no results");
    }
    expect(firstFile.files[0]?.parsedTitle.includes("S01E01")).toBe(true);
    expect(firstFile.files[0]?.seasonNumber).toBe(1);
    expect(firstFile.files[0]?.episodeNumber).toBe(1);

    for (const result of results) {
      scanService.confirmResult({
        resultId: result.id,
        matchedProviderId: result.matchedProviderId,
        matchedTitle: result.matchedTitle,
        matchedYear: result.matchedYear,
        matchedType: "series",
      });
    }

    const item = library.findItemByProvider("tmdb", "1399");
    if (item === null) {
      throw new Error("item not found");
    }
    expect(item.module).toBe("tv");
    expect(item.type).toBe("series");

    const seriesRow = db.prepare("SELECT * FROM series WHERE item_id = ?").get(item.id);
    expect(seriesRow).toBeDefined();
    const seasons = (
      db.prepare("SELECT COUNT(*) AS c FROM seasons WHERE series_id = ?").get(item.id) as {
        c: number;
      }
    ).c;
    expect(seasons).toBe(2);
    const episodes = (
      db.prepare("SELECT COUNT(*) AS c FROM episodes WHERE series_id = ?").get(item.id) as {
        c: number;
      }
    ).c;
    expect(episodes).toBe(3);
    expect(countMediaFiles(db, item.id)).toBe(3);

    rmSync(root, { recursive: true, force: true });
  });

  test("tv: a known series keeps its metadata and gets its files linked", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-tv-known-${Date.now()}`;
    makeMediaTree(root, "tv");
    const rootFolder = library.addRootFolder("tv", root);
    const { id: itemId } = library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Show",
      sortTitle: "The Show",
      year: 2020,
      overview: "Known overview",
      posterPath: "/known.jpg",
      provider: "tmdb",
      providerId: "1399",
      monitor: false,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });
    library.upsertSeries(itemId, {
      itemId,
      network: "",
      firstAirDate: "2020-01-01",
      status: "",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season One",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: null,
              title: "Pilot",
              airDate: null,
              overview: "",
              stillPath: "",
              monitored: true,
            },
          ],
        },
      ],
    });
    const metadata = makeMetadata({
      movies: [],
      series: [{ id: "1399", name: "The Show", firstAirDate: "2020-01-01" }],
    });
    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "tv" });
    await scanService.executeScan(sessionId);
    for (const result of scanService.listResults(sessionId)) {
      scanService.confirmResult({
        resultId: result.id,
        matchedProviderId: result.matchedProviderId,
        matchedTitle: result.matchedTitle,
        matchedYear: result.matchedYear,
        matchedType: "series",
      });
    }

    const item = library.findItemById(itemId);
    expect(item?.overview).toBe("Known overview");
    expect(item?.monitor).toBe(false);
    expect(library.findSeasonsBySeries(itemId)[0]?.title).toBe("Season One");
    expect(library.findEpisodesBySeries(itemId).some((row) => row.title === "Pilot")).toBe(true);
    expect(db.query("SELECT * FROM episode_files").all().length).toBe(3);

    rmSync(root, { recursive: true, force: true });
  });

  test("tv: a file that names no episode is left unlinked and makes no episode", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-tv-nameless-${Date.now()}`;
    writeFile(`${root}/The Show/The Show - S01E00 - Zero.mkv`, "tv data");
    writeFile(`${root}/The Show/The Show - extras.mkv`, "tv data");
    const rootFolder = library.addRootFolder("tv", root);
    const metadata = makeMetadata({
      movies: [],
      series: [{ id: "1399", name: "The Show", firstAirDate: "2020-01-01" }],
    });
    const scan = createScanService({ db, library, metadata, logger: makeLogger() });
    const scanAll = async (): Promise<void> => {
      const sessionId = scan.startScan({ rootFolderId: rootFolder.id, module: "tv" });
      await scan.executeScan(sessionId);
      for (const result of scan.listResults(sessionId)) {
        scan.confirmResult({
          resultId: result.id,
          matchedProviderId: result.matchedProviderId,
          matchedTitle: result.matchedTitle,
          matchedYear: result.matchedYear,
          matchedType: "series",
        });
      }
    };
    const links = (): readonly unknown[] =>
      db
        .query(
          `SELECT m.relative_path AS file, e.episode_number AS episode
           FROM media_files m
           LEFT JOIN episode_files f ON f.media_file_id = m.id
           LEFT JOIN episodes e ON e.id = f.episode_id
           ORDER BY file, episode`,
        )
        .all();

    await scanAll();

    expect(links()).toEqual([
      { file: "The Show/The Show - S01E00 - Zero.mkv", episode: 0 },
      { file: "The Show/The Show - extras.mkv", episode: null },
    ]);
    expect(db.query("SELECT * FROM episodes").all()).toHaveLength(1);

    // A link made by hand is all a linked file gets.
    db.query(
      `INSERT INTO episodes (series_id, season_id, episode_number, title, monitored)
       SELECT series_id, season_id, 7, 'Seven', 1 FROM episodes`,
    ).run();
    db.query("UPDATE episode_files SET episode_id = (SELECT id FROM episodes WHERE episode_number = 7)").run();
    await scanAll();

    expect(links()).toEqual([
      { file: "The Show/The Show - S01E00 - Zero.mkv", episode: 7 },
      { file: "The Show/The Show - extras.mkv", episode: null },
    ]);
    rmSync(root, { recursive: true, force: true });
  });

  test("idempotent re-run does not duplicate items or media files", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-idem-${Date.now()}`;
    makeMediaTree(root, "movies");
    const rootFolder = library.addRootFolder("movies", root);
    const metadata = makeMetadata({
      movies: [{ id: "278", title: "The Matrix", year: 1999 }],
      series: [],
    });

    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "movies" });

    await scanService.executeScan(sessionId);
    const results = scanService.listResults(sessionId);
    const matrix = results.find((r) => r.matchedTitle === "The Matrix");
    if (matrix === undefined) {
      throw new Error("no results");
    }

    scanService.confirmResult({
      resultId: matrix.id,
      matchedProviderId: matrix.matchedProviderId,
      matchedTitle: matrix.matchedTitle,
      matchedYear: matrix.matchedYear,
      matchedType: "movie",
    });

    const sessionId2 = scanService.startScan({ rootFolderId: rootFolder.id, module: "movies" });
    await scanService.executeScan(sessionId2);

    expect(countItems(db, "278")).toBe(1);
    const item = library.findItemByProvider("tmdb", "278");
    if (item === null) {
      throw new Error("item not found");
    }
    expect(countMediaFiles(db, item.id)).toBe(1);

    rmSync(root, { recursive: true, force: true });
  });

  test("a series of another library is refused and keeps its files", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-elsewhere-${Date.now()}`;
    const metadata = makeMetadata({
      movies: [],
      series: [{ id: "1399", name: "The Show", firstAirDate: "2011-04-17" }],
    });
    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const [tv, anime] = await Promise.all(
      (["tv", "anime"] as const).map(async (module) => {
        makeMediaTree(`${root}/${module}`, "tv");
        const folder = library.addRootFolder(module, `${root}/${module}`);
        const sessionId = scanService.startScan({ rootFolderId: folder.id, module });
        await scanService.executeScan(sessionId);
        return { sessionId, results: scanService.listResults(sessionId) };
      }),
    );
    const confirm = (result: ReturnType<typeof scanService.listResults>[number] | undefined): void => {
      scanService.confirmResult({
        resultId: result?.id ?? 0,
        matchedProviderId: "1399",
        matchedTitle: "The Show",
        matchedYear: 2011,
        matchedType: "series",
      });
    };
    confirm(tv?.results[0]);
    const item = library.findItemByProvider("tmdb", "1399");
    const files = countMediaFiles(db, item?.id ?? 0);
    expect(files).toBeGreaterThan(0);

    expect(() => {
      confirm(anime?.results[0]);
    }).toThrow('"The Show" is already in TV');

    expect(library.findItemByProvider("tmdb", "1399")).toEqual(item);
    expect(countMediaFiles(db, item?.id ?? 0)).toBe(files);
    expect(scanService.listResults(anime?.sessionId ?? 0)[0]?.status).toBe("pending");
    rmSync(root, { recursive: true, force: true });
  });

  test("skip result marks skipped", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-skip-${Date.now()}`;
    makeMediaTree(root, "movies");
    const rootFolder = library.addRootFolder("movies", root);
    const metadata = makeMetadata({
      movies: [{ id: "278", title: "The Matrix", year: 1999 }],
      series: [],
    });

    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "movies" });

    await scanService.executeScan(sessionId);
    const [first] = scanService.listResults(sessionId);
    if (first === undefined) {
      throw new Error("no results");
    }

    scanService.skipResult(first.id);
    const skipped = scanService.listResults(sessionId).find((r) => r.id === first.id);
    expect(skipped?.status).toBe("skipped");

    rmSync(root, { recursive: true, force: true });
  });

  test("low confidence stays in review list", async () => {
    const db = freshDb();
    const library = createLibraryRepository(db);
    const root = `${tmpdir()}/cevarr-low-${Date.now()}`;
    writeFile(`${root}/Unknown Movie (1999).mkv`, "movie data");
    const rootFolder = library.addRootFolder("movies", root);
    const metadata = makeMetadata({
      movies: [],
      series: [],
    });

    const scanService = createScanService({ db, library, metadata, logger: makeLogger() });
    const sessionId = scanService.startScan({ rootFolderId: rootFolder.id, module: "movies" });

    await scanService.executeScan(sessionId);
    const [first] = scanService.listResults(sessionId);
    expect(first).toBeDefined();
    expect(first?.matchedTitle).toBe("");
    expect(first?.confidence).toBe(50);
    expect(first?.status).toBe("pending");

    rmSync(root, { recursive: true, force: true });
  });
});
