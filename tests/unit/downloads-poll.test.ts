import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

interface ServerLike {
  readonly port: number;
  readonly stop: () => void | Promise<void>;
}

const databases: Database[] = [];
const servers: ServerLike[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.stop()));
  for (const db of databases.splice(0)) {
    db.close();
  }
});

interface PollResult {
  readonly status: string;
  readonly progress: number;
  readonly error: string;
}

function startFakeQbittorrent(state: string, progress: number): number {
  const instance = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("", {
          headers: { "set-cookie": "QBT_SID_9999=session; HttpOnly; path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/info") {
        return new Response(
          JSON.stringify([
            {
              hash: "poll-hash",
              name: "Test.Movie.2020.1080p.mkv",
              state,
              progress,
              size: 1000,
              save_path: "/downloads",
              category: "movies",
            },
          ]),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  }) as ServerLike;
  servers.push(instance);
  return instance.port;
}

async function pollOnce(state: string, progress: number): Promise<PollResult> {
  const { db } = createTestDatabase("cevarr-downloads-poll-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());

  const port = startFakeQbittorrent(state, progress);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: `http://localhost:${String(port)}`,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });

  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "Test Movie",
    sortTitle: "Test Movie",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "poll-2020",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
    status: "downloading",
  });

  const download = downloads.createDownload({
    itemId: item.id,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: "Test.Movie.2020.1080p.BluRay.x264-GROUP",
    clientId: "poll-hash",
    category: "movies",
    status: "grabbed",
    size: 0,
  });

  const service = createDownloadService({
    db,
    downloads,
    library,
    releases: createReleasesRepository(db),
    settings,
    logger: createLogger({ level: "error", sink: discardLogLine }),
  });

  return (async (): Promise<PollResult> => {
    await service.poll();
    const row = downloads.findDownload(download.id);
    return {
      status: row?.status ?? "",
      progress: row?.progress ?? -1,
      error: row?.error ?? "",
    };
  })();
}

describe("qBittorrent poll states", () => {
  test("imports a completed torrent in the stalledUP state", async () => {
    const result = await pollOnce("stalledUP", 1);
    expect(result.status).toBe("completed");
    expect(result.progress).toBe(1);
    expect(result.error).toBe("");
  });

  test("imports a completed torrent in the queuedUP state", async () => {
    const result = await pollOnce("queuedUP", 1);
    expect(result.status).toBe("completed");
  });

  test("keeps a stalled download active instead of failing it", async () => {
    const result = await pollOnce("stalledDL", 0.4);
    expect(result.status).toBe("downloading");
    expect(result.progress).toBe(0.4);
    expect(result.error).toBe("");
  });

  test("reflects a paused download", async () => {
    const result = await pollOnce("pausedDL", 0.4);
    expect(result.status).toBe("paused");
  });

  test("waits while the torrent is moving", async () => {
    const result = await pollOnce("moving", 1);
    expect(result.status).toBe("grabbed");
  });

  test("fails only on real qBittorrent errors", async () => {
    const error = await pollOnce("error", 0);
    expect(error.status).toBe("failed");
    expect(error.error).toMatch(/error/iu);

    const missing = await pollOnce("missingFiles", 0);
    expect(missing.status).toBe("failed");
    expect(missing.error).toMatch(/missingFiles/u);
  });
});
