import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createDownloadRepository } from "../../src/core/downloads/repository";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-library-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

describe("LibraryRepository", () => {
  test("upsert item creates and re-add updates instead of duplicating", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const first = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "Matrix, The",
      year: 1999,
      overview: "A hacker...",
      posterPath: "/poster.jpg",
      provider: "tmdb",
      providerId: "278",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/movies/The Matrix",
      status: "wanted",
    });
    expect(first.id).toBeGreaterThan(0);

    const second = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix (Updated)",
      sortTitle: "Matrix, The",
      year: 1999,
      overview: "Updated overview",
      posterPath: "/poster2.jpg",
      provider: "tmdb",
      providerId: "278",
      monitor: false,
      rootFolderId: null,
      folderPath: "/data/media/movies/The Matrix",
      status: "available",
    });
    expect(second.id).toBe(first.id);

    const byProvider = repository.findItemByProvider("tmdb", "278");
    expect(byProvider).toBeDefined();
    expect(byProvider?.title).toBe("The Matrix (Updated)");
    expect(byProvider?.monitor).toBe(false);
    expect(byProvider?.status).toBe("available");
  });

  test("movie upsert works alongside item", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "Matrix, The",
      year: 1999,
      overview: "A hacker...",
      posterPath: "/poster.jpg",
      provider: "tmdb",
      providerId: "278",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/movies/The Matrix",
      status: "wanted",
    });
    repository.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 136,
      releaseDate: "1999-03-31",
      studio: "Warner Bros.",
      certification: "R",
    });

    const row = repository.findItemByProvider("tmdb", "278");
    expect(row).toBeDefined();
    expect(row?.id).toBe(item.id);
  });

  test("series upsert creates seasons and episodes", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "Seven families...",
      posterPath: "/poster.jpg",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/Game of Thrones",
      status: "wanted",
    });
    repository.upsertSeries(item.id, {
      itemId: item.id,
      network: "HBO",
      firstAirDate: "2011-04-17",
      status: "Returning Series",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "The first season",
          posterPath: "/s1.jpg",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: 1,
              title: "Winter is Coming",
              airDate: "2011-04-17",
              overview: "The first episode",
              stillPath: "/s1e1.jpg",
              monitored: true,
            },
          ],
        },
      ],
    });

    const row = repository.findItemByProvider("tmdb", "1399");
    expect(row).toBeDefined();
  });

  test("series upsert round-trips TVDB numbering", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Numbered Show",
      sortTitle: "Numbered Show",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "numbered-show",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/numbered-show",
      status: "wanted",
    });
    repository.upsertSeries(item.id, {
      itemId: item.id,
      network: "",
      firstAirDate: "2020-01-01",
      status: "",
      tvdbId: 81_189,
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: null,
              title: "Pilot",
              airDate: "2020-01-01",
              overview: "",
              stillPath: "",
              monitored: true,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 2,
              tvdbEpisodeId: 9001,
            },
          ],
        },
      ],
    });

    const [episode] = repository.findEpisodesBySeries(item.id);
    expect(episode).toBeDefined();
    if (episode !== undefined) {
      expect(episode.tvdbSeasonNumber).toBe(1);
      expect(episode.tvdbEpisodeNumber).toBe(2);
      expect(episode.tvdbEpisodeId).toBe(9001);
    }
  });

  test("a series update keeps monitoring and the TVDB overlay", () => {
    const { db } = createTestDatabase("cevarr-library-monitoring-");
    runMigrations(db, loadCoreMigrations());
    const library = createLibraryRepository(db);
    const { id: itemId } = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Show",
      sortTitle: "Show",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "keep-monitoring",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "wanted",
    });
    const store = (episodeCount: number, tvdbEpisodeId: number | null): void => {
      library.upsertSeries(itemId, {
        itemId,
        network: "",
        firstAirDate: null,
        status: "",
        seasons: [
          {
            seasonNumber: 1,
            title: "",
            overview: "",
            posterPath: "",
            monitored: true,
            episodes: Array.from({ length: episodeCount }, (_unused, index) => ({
              episodeNumber: index + 1,
              absoluteNumber: null,
              title: "",
              airDate: null,
              overview: "",
              stillPath: "",
              monitored: true,
              tvdbEpisodeId,
            })),
          },
        ],
      });
    };
    store(1, 77);
    const [season] = library.findSeasonsBySeries(itemId);
    const [episode] = library.findEpisodesBySeries(itemId);
    library.updateSeasonMonitor(season?.id ?? 0, false);
    library.updateEpisodeMonitor(episode?.id ?? 0, false);

    store(2, null);

    expect(library.findSeasonsBySeries(itemId)[0]?.monitored).toBe(false);
    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes.map((row) => row.monitored)).toEqual([false, false]);
    expect(episodes[0]?.tvdbEpisodeId).toBe(77);
    db.close();
  });

  test("root folders CRUD", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const folder = repository.addRootFolder("movies", "/data/media/movies");
    expect(folder.id).toBeGreaterThan(0);
    expect(folder.module).toBe("movies");
    expect(folder.path).toBe("/data/media/movies");

    const folders = repository.findRootFolders("movies");
    expect(folders).toHaveLength(1);
    const [firstFolder] = folders;
    expect(firstFolder).toBeDefined();
    if (firstFolder !== undefined) {
      expect(firstFolder.path).toBe("/data/media/movies");
    }

    repository.deleteRootFolder(folder.id);
    expect(repository.findRootFolders("movies")).toHaveLength(0);
  });

  test("unmonitorWanted flips only monitored items with no file and nothing in flight", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);
    const mediaFiles = createMediaFilesRepository(db);
    const downloads = createDownloadRepository(db);

    function addMovie(
      providerId: string,
      input: { readonly monitor: boolean; readonly status: string },
    ): number {
      return repository.upsertItem({
        module: "movies",
        type: "movie",
        title: `Movie ${providerId}`,
        sortTitle: `Movie ${providerId}`,
        year: 2024,
        overview: "",
        posterPath: "",
        provider: "tmdb",
        providerId,
        monitor: input.monitor,
        rootFolderId: null,
        folderPath: `/data/media/movies/${providerId}`,
        status: input.status,
      }).id;
    }

    // Wanted: monitored, no file, no download in flight.
    const wanted = addMovie("wanted-1", { monitor: true, status: "wanted" });
    // Available: has a media file — untouched even though monitored.
    const available = addMovie("available-1", { monitor: true, status: "available" });
    mediaFiles.createMediaFile({
      itemId: available,
      path: "/data/media/movies/available-1/movie.mkv",
      relativePath: "movie.mkv",
      size: 1,
      quality: "1080p WEB-DL",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });
    // Downloading: stored status says wanted but a grab is in flight — the
    // derived status is "downloading", so it must stay monitored.
    const downloading = addMovie("downloading-1", { monitor: true, status: "wanted" });
    downloads.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: downloading,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Downloading.Release",
      clientId: "hash-downloading",
      category: "cevarr",
      status: "downloading",
      size: 0,
    });
    // Already unmonitored: untouched (and not counted).
    const unmonitored = addMovie("unmonitored-1", { monitor: false, status: "missing" });

    expect(repository.unmonitorWanted()).toBe(1);
    expect(repository.findItemById(wanted)?.monitor).toBe(false);
    expect(repository.findItemById(available)?.monitor).toBe(true);
    expect(repository.findItemById(downloading)?.monitor).toBe(true);
    expect(repository.findItemById(unmonitored)?.monitor).toBe(false);
    // Repeat calls are no-ops once nothing is wanted.
    expect(repository.unmonitorWanted()).toBe(0);
  });

  test("unmonitorWanted scopes to one module when given", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const movie = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Movie",
      sortTitle: "Movie",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "scope-movie",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/movies/scope-movie",
      status: "wanted",
    });
    const series = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "scope-series",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/scope-series",
      status: "wanted",
    });

    expect(repository.unmonitorWanted("tv")).toBe(1);
    expect(repository.findItemById(series.id)?.monitor).toBe(false);
    expect(repository.findItemById(movie.id)?.monitor).toBe(true);
  });

  test("deriveItemStatus reports available when a media file exists", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);
    const mediaFiles = createMediaFilesRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-available",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-available",
      status: "wanted",
    });
    mediaFiles.createMediaFile({
      itemId: item.id,
      path: "/data/media/tv/derive-available/series.mkv",
      relativePath: "series.mkv",
      size: 1,
      quality: "1080p WEB-DL",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });

    expect(repository.deriveItemStatus(item.id, "tv", "series")).toBe("available");
  });

  test("deriveItemStatus reports downloading when a download is in flight", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);
    const downloads = createDownloadRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-downloading",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-downloading",
      status: "wanted",
    });
    downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: item.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Series.S01E01",
      clientId: "abc123",
      category: "tv",
      status: "downloading",
      size: 0,
    });

    expect(repository.deriveItemStatus(item.id, "tv", "series")).toBe("downloading");
  });

  test("deriveItemStatus reports wanted when monitored with no file and no download", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-wanted",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-wanted",
      status: "wanted",
    });

    expect(repository.deriveItemStatus(item.id, "tv", "series")).toBe("wanted");
  });

  test("deriveItemStatus reports missing for a monitored series with future episodes until they air", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-future",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-future",
      status: "wanted",
    });

    repository.upsertSeries(item.id, {
      itemId: item.id,
      network: "",
      firstAirDate: "2020-01-01",
      status: "",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              title: "Future Episode",
              airDate: "2099-01-01",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: null,
              tvdbEpisodeNumber: null,
              tvdbEpisodeId: null,
            },
          ],
        },
      ],
    });

    // Future-dated: not yet wanted.
    expect(repository.deriveItemStatus(item.id, "tv", "series")).toBe("missing");
  });

  test("deriveItemStatus reports missing when not monitored with no file and no download", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-missing",
      monitor: false,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-missing",
      status: "wanted",
    });

    expect(repository.deriveItemStatus(item.id, "tv", "series")).toBe("missing");
  });

  test("deriveItemStatus returns missing for unknown item or wrong module/type", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Series",
      sortTitle: "Series",
      year: null,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "derive-unknown",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/derive-unknown",
      status: "wanted",
    });

    expect(repository.deriveItemStatus(99_999, "tv", "series")).toBe("missing");
    expect(repository.deriveItemStatus(item.id, "movies", "movie")).toBe("missing");
    expect(repository.deriveItemStatus(item.id, "tv", "movie")).toBe("missing");
  });
});
