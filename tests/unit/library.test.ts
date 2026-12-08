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
