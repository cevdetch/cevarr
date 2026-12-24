import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createDownloadRepository,
  APP_SETTINGS,
  createLibraryRepository,
  createSettingsService,
  createWanted,
  runMigrations,
} from "../../src/core";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { addSeries } from "../fixtures/series";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function wantedFor(db: Database): ReturnType<typeof createWanted> {
  return createWanted({ db, settings: createSettingsService(db, APP_SETTINGS) });
}

const AIRED = "2020-01-01";
const FUTURE = "2999-01-01";

interface Library {
  readonly db: Database;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly addMovie: (title: string, monitor?: boolean) => number;
  readonly addFile: (itemId: number, name: string, episodeId?: number) => void;
  readonly addDownload: (itemId: number, status: string, title?: string) => void;
  readonly statusOf: (itemId: number) => string | undefined;
}

function boot(): Library {
  const { db } = createTestDatabase("cevarr-wanted-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const files = createMediaFilesRepository(db);
  const downloads = createDownloadRepository(db);
  const { id: downloadClientId } = downloads.createDownloadClient({
    name: "Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:1",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  return {
    db,
    library,
    addMovie: (title, monitor = true) =>
      library.upsertItem({
        module: "movies",
        type: "movie",
        title,
        sortTitle: title,
        year: 2020,
        overview: "",
        posterPath: "",
        provider: "tmdb",
        providerId: `movie-${title}`,
        monitor,
        rootFolderId: null,
        folderPath: "",
      }).id,
    addFile(itemId, name, episodeId): void {
      const file = files.createMediaFile({
        itemId,
        path: `/library/${String(itemId)}/${name}`,
        relativePath: name,
        size: 1,
        quality: null,
        codec: null,
        hdr: null,
        language: null,
        releaseGroup: null,
        sourceDownloadId: null,
      });
      if (episodeId !== undefined) {
        files.linkEpisode({ mediaFileId: file.id, episodeId });
      }
    },
    addDownload(itemId, status, title = "Some.Release"): void {
      downloads.createDownload({
        itemId,
        episodeId: null,
        indexerId: null,
        downloadClientId,
        releaseTitle: title,
        clientId: crypto.randomUUID(),
        category: "",
        status,
        size: 0,
      });
    },
    statusOf: (itemId) => wantedFor(db).statuses([itemId]).get(itemId),
  };
}

describe("a movie", () => {
  test("is wanted when monitored without a file, and missing when not monitored", () => {
    const { addMovie, statusOf } = boot();
    expect(statusOf(addMovie("Monitored"))).toBe("wanted");
    expect(statusOf(addMovie("Unmonitored", false))).toBe("missing");
  });

  test("with a file is available and not missing, though it may be upgraded", () => {
    const { db, addMovie, addFile, statusOf } = boot();
    const id = addMovie("Film");
    addFile(id, "Film.2020.480p.DVDRip.mkv");

    expect(statusOf(id)).toBe("available");
    expect(wantedFor(db).missing()).toEqual([]);
  });

  test.each(["grabbed", "downloading", "paused", "completed"])(
    "with a %s download is downloading",
    (status) => {
      const { db, addMovie, addDownload, statusOf } = boot();
      const id = addMovie("Film");
      addDownload(id, status);

      expect(statusOf(id)).toBe("downloading");
      expect(wantedFor(db).missing()).toEqual([]);
      expect(wantedFor(db).targets(id)).toEqual([]);
    },
  );

  test.each(["failed", "deleted"])("with a %s download is still wanted", (status) => {
    const { addMovie, addDownload, statusOf } = boot();
    const id = addMovie("Film");
    addDownload(id, status);
    expect(statusOf(id)).toBe("wanted");
  });
});

describe("a series", () => {
  test("is wanted while any aired monitored episode has no file", () => {
    const { db, library, addFile, statusOf } = boot();
    const { id, episodeIds } = addSeries(library, "Show", [AIRED, AIRED, FUTURE, null]);
    const [first = 0, second = 0] = episodeIds;
    addFile(id, "Show - S01E01.mkv", first);

    expect(statusOf(id)).toBe("wanted");
    expect(wantedFor(db).missing("tv")).toEqual([{ itemId: id, episodeId: second }]);

    library.updateEpisodeMonitor(second, false);
    expect(statusOf(id)).toBe("available");
  });

  test("is missing while nothing has aired", () => {
    const { library, statusOf } = boot();
    expect(statusOf(addSeries(library, "Show", [FUTURE]).id)).toBe("missing");
  });

  test("is downloading when all it lacks is in flight", () => {
    const { library, addFile, addDownload, statusOf } = boot();
    const { id, episodeIds } = addSeries(library, "Show", [AIRED, AIRED, AIRED]);
    addFile(id, "Show - S01E01.mkv", episodeIds[0]);
    addDownload(id, "paused", "Show.S01E02.1080p.WEB-DL");
    expect(statusOf(id)).toBe("wanted");

    addDownload(id, "downloading", "Show.S01E03.1080p.WEB-DL");
    expect(statusOf(id)).toBe("downloading");
  });

  test("with a file that names no known episode is not judged", () => {
    const { db, library, addFile, statusOf } = boot();
    const { id } = addSeries(library, "Show", [AIRED]);
    addFile(id, "Pilot.mkv");

    expect(statusOf(id)).toBe("available");
    expect(wantedFor(db).missing()).toEqual([]);
  });
});

test("one library's missing leaves the others out", () => {
  const { db, library, addMovie } = boot();
  const movie = addMovie("Film");
  const { id, episodeIds } = addSeries(library, "Show", [AIRED]);

  expect(wantedFor(db).missing("movies")).toEqual([{ itemId: movie, episodeId: null }]);
  expect(wantedFor(db).missing()).toEqual([
    { itemId: movie, episodeId: null },
    { itemId: id, episodeId: episodeIds[0] ?? 0 },
  ]);
});
