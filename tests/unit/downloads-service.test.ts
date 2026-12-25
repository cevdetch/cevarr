import { createWanted } from "../../src/core/releases/wanted";
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Release } from "../../src/core/indexers/types";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { IndexerRegistry } from "../../src/core";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

interface ServerLike {
  port: number;
  stop: () => void;
}

const databases: Database[] = [];
const servers: ServerLike[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
  for (const db of databases.splice(0)) {
    db.close();
  }
});

interface AddedTorrent {
  readonly body: string;
}

interface DeletedTorrent {
  readonly body: string;
}

function startFakeQbittorrent(added: AddedTorrent[], deleted: DeletedTorrent[] = []): number {
  const instance = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
      }
      if (url.pathname === "/api/v2/torrents/info") {
        return Response.json([]);
      }
      if (url.pathname === "/api/v2/torrents/categories") {
        return Response.json({ films: { name: "films", savePath: "/downloads/films" } });
      }
      if (url.pathname === "/api/v2/torrents/createCategory") {
        return new Response("", { status: 200 });
      }
      if (url.pathname === "/api/v2/torrents/add") {
        added.push({ body: await request.text() });
        return new Response("Ok.", { status: 200 });
      }
      if (url.pathname === "/api/v2/torrents/delete") {
        deleted.push({ body: await request.text() });
        return new Response("", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
  }) as ServerLike;
  servers.push(instance);
  return instance.port;
}

function setup(serverPort: number): {
  db: Database;
  settings: ReturnType<typeof createSettingsService>;
  downloads: ReturnType<typeof createDownloadRepository>;
  library: ReturnType<typeof createLibraryRepository>;
  releases: ReturnType<typeof createReleasesRepository>;
  itemId: number;
} {
  const { db } = createTestDatabase("cevarr-downloads-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, APP_SETTINGS);
  const downloads = createDownloadRepository(db);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);

  downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: `http://localhost:${serverPort}`,
    username: "admin",
    password: "secret",
    categoryMap: [{ module: "movies", category: "films" }],
    pathMapping: [{ remote: "/downloads", local: "/mnt/downloads" }],
    enabled: true,
  });

  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "The Matrix",
    sortTitle: "The Matrix",
    year: 1999,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "603",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });

  return { db, settings, downloads, library, releases, itemId: item.id };
}

describe("DownloadService.grab", () => {
  test("falls back to the first enabled client and uses its category map", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    await service.grab({
      itemId,
      releaseTitle: "The.Matrix.1999.1080p.BluRay.x264",
      link: "magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01",
    });

    expect(added.length).toBe(1);
    expect(added[0]?.body).toContain("films");
    expect(createWanted({ db, settings }).statuses([itemId]).get(itemId)).toBe("downloading");

    const rows = downloads.listDownloads({ itemId });
    expect(rows.length).toBe(1);
    expect(rows[0]?.clientId).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(rows[0]?.category).toBe("films");
  });

  test("uses the configured default client over the first enabled client", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const second = downloads.createDownloadClient({
      name: "Secondary",
      type: "qbittorrent",
      baseUrl: `http://localhost:${port}`,
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const first = downloads.listDownloadClients().find((row) => row.id !== second.id);
    expect(first).toBeDefined();
    settings.set("downloads.defaultClient", String(second.id));

    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });
    await service.grab({
      itemId,
      releaseTitle: "The.Matrix.1999.1080p.BluRay.x264",
      link: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
    });

    const [row] = downloads.listDownloads({ itemId });
    expect(row?.downloadClientId).toBe(second.id);
    expect(row?.category).toBe("movies");
  });

  test("rejects an empty download link", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    let caught: Error | null = null;
    try {
      await service.grab({ itemId, releaseTitle: "The.Matrix.1999.1080p.BluRay.x264", link: "" });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught?.message).toMatch(/no download link/iu);
    expect(added.length).toBe(0);
  });
});

describe("DownloadService.retryDownload", () => {
  test("grabs the next best release and retires the failed row", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const indexer = createIndexerRegistry(db, logger, settings).add({
      name: "Fake",
      url: "http://indexer.test",
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "movies",
      rateLimitMs: 0,
    });

    const current = "The.Matrix.1999.1080p.BluRay.x264";
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
    });
    await service.grab({
      itemId,
      releaseTitle: current,
      link: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
    });
    const [failed] = downloads.listDownloads({ itemId });
    if (failed === undefined) {
      throw new Error("expected a queued download");
    }
    service.failDownload(failed.id, "no seeds");

    const candidates: Release[] = [
      {
        title: current,
        size: 1000,
        seeders: 1,
        leechers: 0,
        peers: 1,
        infohash: null,
        guid: null,
        indexer: "Fake",
        category: null,
        publishDate: null,
        link: "magnet:?xt=urn:btih:3333333333333333333333333333333333333333",
      },
      {
        title: "The.Matrix.1999.2160p.BluRay.x265-GROUP",
        size: 2000,
        seeders: 10,
        leechers: 0,
        peers: 10,
        infohash: null,
        guid: null,
        indexer: "Fake",
        category: null,
        publishDate: null,
        link: "magnet:?xt=urn:btih:4444444444444444444444444444444444444444",
      },
    ];
    const indexers = {
      enabled: () => [{ id: indexer.id, name: "Fake", priority: 0 }],
      search: async () => candidates,
    } as unknown as IndexerRegistry;

    const retrying = createDownloadService({
      db,
      downloads,
      library,
      releases,
      indexers,
      grabDecision: testGrabDecision(db, indexers),
      settings,
      logger,
    });
    const result = await retrying.retryDownload(failed.id);

    expect(result.grabbed).toBe(true);
    expect(result.releaseTitle).toBe("The.Matrix.1999.2160p.BluRay.x265-GROUP");
    const rows = downloads.listDownloads({ itemId });
    expect(rows.find((row) => row.id === failed.id)?.status).toBe("deleted");
    expect(rows.some((row) => row.releaseTitle === result.releaseTitle)).toBe(true);
    expect(added.length).toBe(2);
  });
});

describe("DownloadService.poll missing torrent", () => {
  test("marks a download failed when the torrent was removed from the client", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    const [client] = downloads.listDownloadClients();
    if (client === undefined) {
      throw new Error("expected a download client");
    }
    const download = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
      clientId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      category: "films",
      status: "downloading",
      size: 1000,
    });
    // Backdate past the 90s grace period for freshly grabbed torrents.
    db.prepare("UPDATE downloads SET grabbed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(
      download.id,
    );

    await service.poll();

    const row = downloads.findDownload(download.id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("no longer present");
  });

  test("keeps a freshly grabbed download that is not yet in the client list", async () => {
    const added: AddedTorrent[] = [];
    const port = startFakeQbittorrent(added);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    const [client] = downloads.listDownloadClients();
    if (client === undefined) {
      throw new Error("expected a download client");
    }
    const download = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Fresh.Grab.2024.1080p",
      clientId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      category: "films",
      status: "grabbed",
      size: 0,
    });

    await service.poll();

    expect(downloads.findDownload(download.id)?.status).toBe("grabbed");
  });
});

describe("DownloadService.deleteForItem", () => {
  test("removes the item's torrents from qBittorrent with files and marks rows deleted", async () => {
    const added: AddedTorrent[] = [];
    const deleted: DeletedTorrent[] = [];
    const port = startFakeQbittorrent(added, deleted);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    const [client] = downloads.listDownloadClients();
    if (client === undefined) {
      throw new Error("expected a download client");
    }
    const active = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
      clientId: "cccccccccccccccccccccccccccccccccccccccc",
      category: "films",
      status: "completed",
      size: 1000,
    });
    const stale = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Matrix.1999.720p.WEB-DL-GROUP",
      clientId: "dddddddddddddddddddddddddddddddddddd",
      category: "films",
      status: "imported",
      size: 1000,
    });
    const gone = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Matrix.1999.480p-GROUP",
      clientId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      category: "films",
      status: "deleted",
      size: 1000,
    });

    await service.deleteForItem(itemId, true);

    expect(deleted.length).toBe(2);
    const bodies = deleted.map((entry) => entry.body).join("\n");
    expect(bodies).toContain("cccccccccccccccccccccccccccccccccccccccc");
    expect(bodies).toContain("dddddddddddddddddddddddddddddddddddd");
    expect(bodies).not.toContain("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
    expect(bodies).toContain("deleteFiles=true");
    expect(downloads.findDownload(active.id)?.status).toBe("deleted");
    expect(downloads.findDownload(stale.id)?.status).toBe("deleted");
    expect(downloads.findDownload(gone.id)?.status).toBe("deleted");
  });

  test("keeps torrent files when deleteFiles is false", async () => {
    const added: AddedTorrent[] = [];
    const deleted: DeletedTorrent[] = [];
    const port = startFakeQbittorrent(added, deleted);
    const { db, settings, downloads, library, releases, itemId } = setup(port);
    const service = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });

    const [client] = downloads.listDownloadClients();
    if (client === undefined) {
      throw new Error("expected a download client");
    }
    downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
      clientId: "ffffffffffffffffffffffffffffffffffffffff",
      category: "films",
      status: "completed",
      size: 1000,
    });

    await service.deleteForItem(itemId, false);

    expect(deleted.length).toBe(1);
    expect(deleted[0]?.body).toContain("deleteFiles=false");
  });
});
