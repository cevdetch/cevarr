import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { runMigrations } from "../../src/core/migrations";
import { loadCoreMigrations } from "../fixtures/migrations";
import { createDownloadRepository } from "../../src/core/downloads/repository";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-downloads-");
  runMigrations(db, loadCoreMigrations());
  return db;
}

describe("download repository", () => {
  test("create and list download clients", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "My qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    expect(client.name).toBe("My qBittorrent");
    expect(client.type).toBe("qbittorrent");
    expect(client.baseUrl).toBe("http://localhost:8080");
    expect(client.enabled).toBe(true);

    const clients = repository.listDownloadClients();
    expect(clients).toHaveLength(1);
    expect(clients.at(0)?.id).toBe(client.id);
  });

  test("find download client by id", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    expect(repository.findDownloadClient(client.id)?.name).toBe("Client");
    expect(repository.findDownloadClient(99_999)).toBeNull();
  });

  test("update download client", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Old",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const updated = repository.updateDownloadClient(client.id, { name: "New" });
    expect(updated?.name).toBe("New");
    expect(updated?.baseUrl).toBe("http://localhost:8080");
    expect(repository.updateDownloadClient(99_999, { name: "X" })).toBeNull();
  });

  test("delete download client", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    expect(repository.deleteDownloadClient(client.id)).toBe(true);
    expect(repository.deleteDownloadClient(client.id)).toBe(false);
    expect(repository.listDownloadClients()).toHaveLength(0);
  });

  test("create download and list by status", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const download = repository.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Test Release",
      clientId: "abc123",
      category: "cevarr",
      status: "grabbed",
      size: 1000,
    });

    expect(download.releaseTitle).toBe("Test Release");
    expect(download.status).toBe("grabbed");
    expect(download.clientId).toBe("abc123");

    const grabbed = repository.listDownloads({ status: "grabbed" });
    expect(grabbed).toHaveLength(1);
    expect(grabbed.at(0)?.itemId).toBeNull();

    const none = repository.listDownloads({ status: "completed" });
    expect(none).toHaveLength(0);
  });

  test("find download by client id", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    repository.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Test",
      clientId: "hash-xyz",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    expect(repository.findDownloadByClientId("hash-xyz")?.releaseTitle).toBe("Test");
    expect(repository.findDownloadByClientId("nope")).toBeNull();
  });

  test("update download status and mark imported", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    const client = repository.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const download = repository.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Test",
      clientId: "hash-1",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    const updated = repository.updateDownload(download.id, {
      status: "downloading",
      progress: 50,
    });
    expect(updated?.status).toBe("downloading");
    expect(updated?.progress).toBe(50);

    const imported = repository.markImported(download.id);
    expect(imported?.status).toBe("imported");
    expect(imported?.importedAt).not.toBeNull();
  });

  test("create and list history", () => {
    const db = freshDb();
    const repository = createDownloadRepository(db);

    repository.createHistory({
      itemId: null,
      episodeId: null,
      eventType: "grab",
      data: { title: "Test" },
    });

    const history = repository.listHistory();
    expect(history).toHaveLength(1);
    expect(history.at(0)?.eventType).toBe("grab");
    expect(history.at(0)?.data.title).toBe("Test");

    const empty = repository.listHistory({ itemId: 999 });
    expect(empty).toHaveLength(0);
  });
});

interface TestDatabase {
  readonly db: Database;
  readonly close: () => void;
}
