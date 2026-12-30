import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createLibraryRepository,
  createReleasesRepository,
  createSettingsService,
  createWanted,
  runMigrations,
} from "../../src/core";
import type { ItemStatus } from "../../src/core";
import { defaultProfileFor } from "../../src/core/releases/quality";
import { isWorse } from "../../src/core/releases/wanted";
import type { ComparedFile } from "../../src/core/releases/wanted";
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

  test.each(["grabbed", "downloading", "paused", "completed"])("with a %s download is downloading", (status) => {
    const { db, addMovie, addDownload, statusOf } = boot();
    const id = addMovie("Film");
    addDownload(id, status);

    expect(statusOf(id)).toBe("downloading");
    expect(wantedFor(db).missing()).toEqual([]);
    expect(wantedFor(db).targets(id)).toEqual([]);
  });

  test.each(["failed", "deleted"])("with a %s download is still wanted", (status) => {
    const { addMovie, addDownload, statusOf } = boot();
    const id = addMovie("Film");
    addDownload(id, status);
    expect(statusOf(id)).toBe("wanted");
  });
});

function movieReleased(releaseDate: string): { box: Library; id: number } {
  const box = boot();
  const id = box.addMovie("Film");
  box.library.upsertMovie(id, {
    itemId: id,
    runtime: null,
    releaseDate,
    studio: "",
    certification: "",
  });
  return { box, id };
}

describe("a movie before its release date", () => {
  test("is upcoming, neither missing nor wanted", () => {
    const { box, id } = movieReleased(FUTURE);

    expect(box.statusOf(id)).toBe("upcoming");
    expect(wantedFor(box.db).missing()).toEqual([]);
    expect(wantedFor(box.db).targets(id)).toEqual([]);
    expect(wantedFor(box.db).releaseStates([id], AIRED).items.get(id)).toBe("upcoming");
  });

  test("is upcoming when it is not monitored either", () => {
    const { box, id } = movieReleased(FUTURE);
    box.library.updateItemMonitor(id, false);

    expect(box.statusOf(id)).toBe("upcoming");
  });

  test.each<[string, string, ItemStatus]>([
    ["on the release day", "2026-03-15", "wanted"],
    ["the day before", "2026-03-16", "upcoming"],
    ["without a date", "", "wanted"],
    ["in the release month", "2026-03", "wanted"],
    ["before the release year", "2027", "upcoming"],
  ])("%s", (_name, releaseDate, status) => {
    const { box, id } = movieReleased(releaseDate);
    const wanted = createWanted({
      db: box.db,
      settings: createSettingsService(box.db, APP_SETTINGS),
      now: () => new Date("2026-03-15T12:00:00Z"),
    });

    expect(wanted.statuses([id]).get(id)).toBe(status);
  });

  test("stays as it is once it has a file", () => {
    const { box, id } = movieReleased(FUTURE);
    const releases = createReleasesRepository(box.db);
    const profile = releases.createQualityProfile({
      name: "2160p",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "WEB-DL" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    releases.setItemQualityProfile(id, profile.id);
    box.addFile(id, "Film.2020.1080p.WEB-DL.mkv");

    expect(box.statusOf(id)).toBe("available");
    expect(wantedFor(box.db).targets(id)).toHaveLength(1);
  });

  test("is downloading while a release of it is in flight", () => {
    const { box, id } = movieReleased(FUTURE);
    box.addDownload(id, "downloading");

    expect(box.statusOf(id)).toBe("downloading");
  });
});

describe("a series", () => {
  test("is wanted while any aired monitored episode has no file", () => {
    const { db, library, addFile, statusOf } = boot();
    const { id, episodeIds } = addSeries(library, "Show", [AIRED, AIRED, FUTURE, null]);
    const [first = 0, second = 0] = episodeIds;
    addFile(id, "Show - S01E01.mkv", first);

    expect(statusOf(id)).toBe("wanted");
    expect(wantedFor(db).missing("tv")).toEqual([{ itemId: id, episodeId: second, versionId: null }]);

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

function compared(quality: string | null, relativePath = "Film.mkv", language = ""): ComparedFile {
  return { quality, relativePath, language, releaseTitle: null };
}

function worse(next: ComparedFile, current: ComparedFile, languages: readonly string[] = []): boolean {
  const profile = { ...defaultProfileFor("movies"), languages };
  return isWorse([next], [current], { profile, original: "en" });
}

describe("a release or file that is worse than what is on disk", () => {
  test("is one of a lower quality, not an equal or a higher one", () => {
    expect(worse(compared("1080p web-dl"), compared("1080p bluray"))).toBe(true);
    expect(worse(compared("1080p web-dl"), compared("1080p web-dl"))).toBe(false);
    expect(worse(compared("1080p bluray"), compared("1080p web-dl"))).toBe(false);
  });

  test("compares qualities outside the list by resolution, then source", () => {
    expect(worse(compared("720p web-dl"), compared("1080p web-dl"))).toBe(true);
    expect(worse(compared("1080p web-dl"), compared("720p web-dl"))).toBe(false);
    expect(worse(compared("720p bluray"), compared("720p web-dl"))).toBe(false);
  });

  test("is not judged when the quality on disk is unknown or nothing is on disk", () => {
    const profile = defaultProfileFor("movies");

    expect(worse(compared("720p web-dl"), compared(null))).toBe(false);
    expect(isWorse([compared("720p web-dl")], [], { profile, original: "en" })).toBe(false);
  });

  test("goes by the audio language first, then by quality", () => {
    const german = (quality: string): ComparedFile => compared(quality, "Film.mkv", "de");
    const languages = ["tr", "de"];
    const turkish = compared("1080p web-dl", "Film.mkv", "tr");

    expect(worse(german("1080p bluray"), turkish, languages)).toBe(true);
    expect(worse(turkish, german("1080p bluray"), languages)).toBe(false);
    expect(worse(german("1080p web-dl"), german("1080p bluray"), languages)).toBe(true);
  });

  test("goes by quality alone when the languages of a file were not read", () => {
    const unread = { ...compared("1080p web-dl"), language: null };

    expect(worse(compared("720p web-dl", "Film.mkv", "tr"), unread, ["tr"])).toBe(true);
    expect(worse(compared("2160p web-dl", "Film.mkv", "en"), unread, ["tr"])).toBe(false);
  });
});

test("one library's missing leaves the others out", () => {
  const { db, library, addMovie } = boot();
  const movie = addMovie("Film");
  const { id, episodeIds } = addSeries(library, "Show", [AIRED]);

  expect(wantedFor(db).missing("movies")).toEqual([{ itemId: movie, episodeId: null, versionId: null }]);
  expect(wantedFor(db).missing()).toEqual([
    { itemId: movie, episodeId: null, versionId: null },
    { itemId: id, episodeId: episodeIds[0] ?? 0, versionId: null },
  ]);
});

function newDownload(
  { db }: Library,
  { itemId, status }: { readonly itemId: number; readonly status: string },
  { title = "Some.Release", episodeId = null }: { title?: string; episodeId?: number | null } = {},
): number {
  const downloads = createDownloadRepository(db);
  const [client] = downloads.listDownloadClients();
  return downloads.createDownload({
    itemId,
    episodeId,
    indexerId: null,
    downloadClientId: client?.id ?? 0,
    releaseTitle: title,
    clientId: crypto.randomUUID(),
    category: "",
    status,
    size: 0,
  }).id;
}

function shown({ db }: Library, itemId: number): readonly number[] {
  return (wantedFor(db).downloads([itemId]).get(itemId) ?? []).map((row) => row.id);
}

describe("the downloads that matter", () => {
  test("are those in flight and the failures, failures first", () => {
    const harness = boot();
    const id = harness.addMovie("Film");
    const failed = newDownload(harness, { itemId: id, status: "failed" });
    const rest = ["grabbed", "downloading", "paused", "completed"].map((status) => {
      const other = harness.addMovie(status);
      return { other, download: newDownload(harness, { itemId: other, status }) };
    });
    newDownload(harness, { itemId: harness.addMovie("Done"), status: "imported" });

    expect(shown(harness, id)).toEqual([failed]);
    for (const { other, download } of rest) {
      expect(shown(harness, other)).toEqual([download]);
    }
    expect(wantedFor(harness.db).downloads(rest.map(({ other }) => other)).size).toBe(4);
  });

  test("leave out a failure that a newer download or a file answers", () => {
    const harness = boot();
    const retried = harness.addMovie("Retried");
    newDownload(harness, { itemId: retried, status: "failed" });
    const newer = newDownload(harness, { itemId: retried, status: "downloading" });
    const held = harness.addMovie("Held");
    newDownload(harness, { itemId: held, status: "failed" });
    harness.addFile(held, "Held.2020.1080p.WEB-DL.mkv");

    expect(shown(harness, retried)).toEqual([newer]);
    expect(shown(harness, held)).toEqual([]);
  });

  test("judge a failed episode by that episode alone", () => {
    const harness = boot();
    const { id, episodeIds } = addSeries(harness.library, "Show", [AIRED, AIRED, AIRED]);
    const [first = 0, second = 0, third = 0] = episodeIds;
    const stands = newDownload(harness, { itemId: id, status: "failed" }, { episodeId: first });
    newDownload(harness, { itemId: id, status: "failed" }, { episodeId: second });
    const busy = newDownload(harness, { itemId: id, status: "downloading" }, { episodeId: second });
    newDownload(harness, { itemId: id, status: "failed" }, { episodeId: third });
    harness.addFile(id, "Show.S01E03.mkv", third);

    expect(shown(harness, id)).toEqual([stands, busy]);
  });

  test("count only what had aired when a season pack failed", () => {
    const harness = boot();
    const { id, episodeIds } = addSeries(harness.library, "Show", [AIRED, FUTURE]);
    const [first = 0] = episodeIds;
    const failed = newDownload(harness, { itemId: id, status: "failed" }, { title: "Show.S01.1080p.WEB-DL" });

    expect(shown(harness, id)).toEqual([failed]);
    harness.addFile(id, "Show.S01E01.mkv", first);
    expect(shown(harness, id)).toEqual([]);
  });

  test("leave out a failure that an older row in flight answers", () => {
    const harness = boot();
    const movie = harness.addMovie("Film");
    const retried = newDownload(harness, { itemId: movie, status: "downloading" });
    newDownload(harness, { itemId: movie, status: "failed" });
    const { id, episodeIds } = addSeries(harness.library, "Show", [AIRED, AIRED]);
    const [first = 0, second = 0] = episodeIds;
    const busy = newDownload(harness, { itemId: id, status: "paused" }, { episodeId: first });
    newDownload(harness, { itemId: id, status: "failed" }, { episodeId: first });
    const stands = newDownload(harness, { itemId: id, status: "failed" }, { episodeId: second });

    expect(shown(harness, movie)).toEqual([retried]);
    expect(shown(harness, id)).toEqual([stands, busy]);
  });

  test("say what each was for", () => {
    const harness = boot();
    const { id, episodeIds } = addSeries(harness.library, "Show", [AIRED, AIRED]);
    newDownload(harness, { itemId: id, status: "downloading" }, { title: "Show.S01.1080p.WEB-DL" });
    newDownload(harness, { itemId: id, status: "paused" }, { episodeId: episodeIds[1] ?? 0 });

    expect(
      wantedFor(harness.db)
        .downloads([id])
        .get(id)
        ?.map((row) => row.scope),
    ).toEqual([
      { kind: "episodes", episodes: [{ season: 1, episode: 2 }] },
      { kind: "season", season: 1 },
    ]);
  });

  test("take a missing reason from the last failure in history", () => {
    const harness = boot();
    const id = harness.addMovie("Film");
    const downloads = createDownloadRepository(harness.db);
    newDownload(harness, { itemId: id, status: "failed" }, { title: "Film.1080p" });
    for (const reason of ["First reason", "Last reason"]) {
      downloads.createHistory({
        itemId: id,
        episodeId: null,
        eventType: "failure",
        data: { releaseTitle: "Film.1080p", reason },
      });
    }

    expect(wantedFor(harness.db).downloads([id]).get(id)?.[0]?.error).toBe("Last reason");
  });
});
