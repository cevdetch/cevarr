import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createDownloadRepository } from "../../src/core/downloads/repository";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-library-find-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

describe("LibraryRepository.findItems", () => {
  test("lists movies with total and pagination", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    for (let i = 1; i <= 5; i += 1) {
      repository.upsertItem({
        module: "movies",
        type: "movie",
        title: `Movie ${i}`,
        sortTitle: `Movie ${i}`,
        year: 2000 + i,
        overview: "",
        posterPath: "",
        provider: "tmdb",
        providerId: String(i),
        monitor: true,
        rootFolderId: null,
        folderPath: "",
        status: i % 2 === 0 ? "available" : "missing",
      });
    }

    const result = repository.findItems({ module: "movies", type: "movie", limit: 2, offset: 0 });
    expect(result.total).toBe(5);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.title).toBe("Movie 1");
    expect(result.items[1]?.title).toBe("Movie 2");

    const second = repository.findItems({ module: "movies", type: "movie", limit: 2, offset: 2 });
    expect(second.items).toHaveLength(2);
    expect(second.items[0]?.title).toBe("Movie 3");
  });

  test("filters by status", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Available",
      sortTitle: "Available",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "a",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "available",
    });
    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Missing",
      sortTitle: "Missing",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "b",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });

    const available = repository.findItems({
      module: "movies",
      type: "movie",
      status: "available",
      limit: 10,
      offset: 0,
    });
    expect(available.total).toBe(1);
    expect(available.items[0]?.title).toBe("Available");

    const missing = repository.findItems({
      module: "movies",
      type: "movie",
      status: "missing",
      limit: 10,
      offset: 0,
    });
    expect(missing.total).toBe(1);
    expect(missing.items[0]?.title).toBe("Missing");
  });

  test("filters by monitor", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Monitored",
      sortTitle: "Monitored",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "a",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });
    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "Unmonitored",
      sortTitle: "Unmonitored",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "b",
      monitor: false,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });

    const monitored = repository.findItems({
      module: "movies",
      type: "movie",
      monitor: true,
      limit: 10,
      offset: 0,
    });
    expect(monitored.total).toBe(1);
    expect(monitored.items[0]?.title).toBe("Monitored");
  });

  test("searches by query", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "Matrix, The",
      year: 1999,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "a",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });
    repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix Reloaded",
      sortTitle: "Matrix Reloaded, The",
      year: 2003,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "b",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });

    const result = repository.findItems({
      module: "movies",
      type: "movie",
      query: "Matrix",
      limit: 10,
      offset: 0,
    });
    expect(result.total).toBe(2);
    expect(result.items.map((item) => item.title).toSorted()).toEqual([
      "The Matrix",
      "The Matrix Reloaded",
    ]);
  });

  test("deleteItem removes rows", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);

    const item = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "To Delete",
      sortTitle: "To Delete",
      year: 2000,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "delete-me",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "missing",
    });
    repository.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 100,
      releaseDate: "2000-01-01",
      studio: "Studio",
      certification: "PG",
    });

    expect(repository.findItemById(item.id)).not.toBeNull();
    expect(repository.deleteItem(item.id)).toBe(true);
    expect(repository.findItemById(item.id)).toBeNull();
    expect(repository.deleteItem(99_999)).toBe(false);
  });

  test("deleteItem clears child rows referencing the item", () => {
    const db = freshDb();
    const repository = createLibraryRepository(db);
    const downloads = createDownloadRepository(db);

    const item = repository.upsertItem({
      module: "movies",
      type: "movie",
      title: "With Downloads",
      sortTitle: "With Downloads",
      year: 2024,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "with-downloads",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "downloading",
    });
    repository.upsertMovie(item.id, {
      itemId: item.id,
      runtime: 120,
      releaseDate: "2024-01-01",
      studio: "Studio",
      certification: "PG",
    });

    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:9999",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: item.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "With.Downloads.2024.1080p",
      clientId: "cccccccccccccccccccccccccccccccccccccccc",
      category: "movies",
      status: "downloading",
      size: 1000,
    });
    downloads.createHistory({
      itemId: item.id,
      episodeId: null,
      eventType: "grabbed",
      data: { releaseTitle: "With.Downloads.2024.1080p" },
    });

    expect(repository.deleteItem(item.id)).toBe(true);
    expect(repository.findItemById(item.id)).toBeNull();
    expect(downloads.listDownloads({ itemId: item.id })).toEqual([]);
    expect(downloads.listHistory({ itemId: item.id })).toEqual([]);
    expect(repository.deleteItem(item.id)).toBe(false);
  });
});
