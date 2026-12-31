import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createLibraryRepository } from "../../src/core/library/repository";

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
    });
    expect(second.id).toBe(first.id);

    const byProvider = repository.findItemByProvider("tmdb", "278", "movie");
    expect(byProvider).toBeDefined();
    expect(byProvider?.title).toBe("The Matrix (Updated)");
    expect(byProvider?.monitor).toBe(false);
  });

  test("an update without titles or language keeps the known ones", () => {
    const repository = createLibraryRepository(freshDb());
    const item = {
      module: "movies",
      type: "movie",
      title: "Amelie",
      sortTitle: "Amelie",
      year: 2001,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "194",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    };
    const title = { language: "fr", title: "Le Fabuleux Destin d'Amélie Poulain" };
    const { id } = repository.upsertItem({ ...item, originalLanguage: "fr", titles: [title] });
    expect(repository.upsertItem(item).originalLanguage).toBe("fr");
    expect(repository.findTitles([id]).get(id)).toMatchObject([title]);

    repository.upsertItem({ ...item, titles: [] });
    expect(repository.findTitles([id]).size).toBe(0);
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
    });
    repository.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 136,
      releaseDate: "1999-03-31",
      studio: "Warner Bros.",
      certification: "R",
    });

    const row = repository.findItemByProvider("tmdb", "278", "movie");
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

    const row = repository.findItemByProvider("tmdb", "1399", "series");
    expect(row).toBeDefined();
  });

  test("findItemByProvider matches only items of the requested type", () => {
    const repository = createLibraryRepository(freshDb());
    const movie = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Memento",
      sortTitle: "Memento",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "77",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });
    const series = repository.upsertItem({
      module: "tv",
      type: "series",
      title: "Frieren",
      sortTitle: "Frieren",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "209867",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });

    expect(repository.findItemByProvider("tmdb", "77", "movie")?.id).toBe(movie.id);
    expect(repository.findItemByProvider("tmdb", "77", "series")).toBeNull();
    expect(repository.findItemByProvider("tmdb", "209867", "series")?.id).toBe(series.id);
    expect(repository.findItemByProvider("tmdb", "209867", "movie")).toBeNull();
    expect(repository.findItemByProvider("tmdb", "77", "album")).toBeNull();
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

  test("a series update keeps monitoring, the TVDB overlay and a known length", () => {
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
    });
    const store = (episodeCount: number, tvdbEpisodeId: number | null, runtime: number | null): void => {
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
              runtime,
              overview: "",
              stillPath: "",
              monitored: true,
              tvdbEpisodeId,
            })),
          },
        ],
      });
    };
    store(1, 77, 45);
    const [season] = library.findSeasonsBySeries(itemId);
    const [episode] = library.findEpisodesBySeries(itemId);
    library.updateSeasonMonitor(season?.id ?? 0, false);
    library.updateEpisodeMonitor(episode?.id ?? 0, false);

    store(2, null, null);

    expect(library.findSeasonsBySeries(itemId)[0]?.monitored).toBe(false);
    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes.map((row) => row.monitored)).toEqual([false, false]);
    expect(episodes[0]?.tvdbEpisodeId).toBe(77);
    expect(episodes.map((row) => row.runtime)).toEqual([45, null]);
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
});
