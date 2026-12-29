import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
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
import type { DownloadRepository, DownloadService } from "../../src/core";
import { createQbittorrentAdapter } from "../../src/core/downloads/qbittorrent";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

/** Answers like qBittorrent: unknown endpoints are 404, missing parameters 400. */
function startQbittorrent(options: {
  readonly version: 4 | 5;
  readonly torrents?: () => readonly Record<string, unknown>[];
}): { readonly url: string; readonly calls: string[]; readonly stop: () => Promise<void> } {
  const calls: string[] = [];
  const required: Record<string, readonly string[]> = {
    "/api/v2/torrents/delete": ["hashes", "deleteFiles"],
    ...(options.version === 5
      ? { "/api/v2/torrents/stop": ["hashes"], "/api/v2/torrents/start": ["hashes"] }
      : { "/api/v2/torrents/pause": ["hashes"], "/api/v2/torrents/resume": ["hashes"] }),
  };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        return new Response("", { headers: { "set-cookie": "SID=session; path=/" } });
      }
      if (pathname === "/api/v2/torrents/info") {
        return Response.json(options.torrents?.() ?? []);
      }
      if (pathname === "/api/v2/torrents/add") {
        return new Response("Ok.");
      }
      const parameters = required[pathname];
      if (parameters === undefined) {
        return new Response("", { status: 404 });
      }
      const body = new URLSearchParams(await request.text());
      if (parameters.some((name) => !body.has(name))) {
        return new Response("", { status: 400 });
      }
      calls.push(`${pathname} ${body.toString()}`);
      return new Response("");
    },
  });
  return {
    url: `http://localhost:${String(server.port)}`,
    calls,
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  };
}

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  setSystemTime();
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

describe("qBittorrent commands", () => {
  test.each([
    [4, "pause", "resume"],
    [5, "stop", "start"],
  ] as const)("version %i pauses, resumes and deletes", async (version, pause, resume) => {
    const server = startQbittorrent({ version });
    cleanups.push(server.stop);
    const adapter = createQbittorrentAdapter({ baseUrl: server.url, username: "", password: "" });

    await adapter.pause("abc");
    await adapter.resume("abc");
    await adapter.remove("abc", true);

    expect(server.calls).toEqual([
      `/api/v2/torrents/${pause} hashes=abc`,
      `/api/v2/torrents/${resume} hashes=abc`,
      "/api/v2/torrents/delete hashes=abc&deleteFiles=true",
    ]);
  });

  test("a base32 magnet resolves to the hex hash the client reports", async () => {
    const server = startQbittorrent({ version: 5 });
    cleanups.push(server.stop);
    const adapter = createQbittorrentAdapter({ baseUrl: server.url, username: "", password: "" });

    const hash = await adapter.add({
      link: `magnet:?xt=urn:btih:${"A".repeat(31)}B&dn=x`,
      category: "",
      savePath: null,
    });

    expect(hash).toBe(`${"0".repeat(39)}1`);
  });
});

function boot(torrent: { progress: number }): {
  readonly service: DownloadService;
  readonly downloads: DownloadRepository;
  readonly add: (status: string) => number;
} {
  const server = startQbittorrent({
    version: 5,
    torrents: () => [{ hash: "abc", name: "Film", state: "downloading", ...torrent }],
  });
  const { db }: { readonly db: Database } = createTestDatabase("cevarr-poll-settled-");
  cleanups.push(server.stop, () => {
    db.close();
  });
  runMigrations(db, loadCoreMigrations());
  const downloads = createDownloadRepository(db);
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: server.url,
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const service = createDownloadService({
    db,
    downloads,
    library: createLibraryRepository(db),
    releases: createReleasesRepository(db),
    settings: createSettingsService(db, APP_SETTINGS),
    logger: createLogger({ level: "error", sink: discardLogLine }),
  });
  const add = (status: string): number =>
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Film",
      clientId: "abc",
      category: "",
      status,
      size: 0,
    }).id;
  return { service, downloads, add };
}

/** Polls every ten minutes for so many hours. */
async function pollFor(service: DownloadService, hours: number): Promise<void> {
  for (let at = 0; at < hours * 6; at += 1) {
    setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
    // eslint-disable-next-line eslint/no-await-in-loop -- polls follow one another
    await service.poll();
  }
}

describe("poll keeps settled downloads settled", () => {
  test("a removed download is not revived by its torrent", async () => {
    const { service, downloads, add } = boot({ progress: 0.5 });
    const id = add("deleted");

    await service.poll();

    expect(downloads.findDownload(id)?.status).toBe("deleted");
  });

  test("a day without progress fails the download for good", async () => {
    const { service, downloads, add } = boot({ progress: 0.5 });
    const id = add("downloading");
    await service.poll();
    await pollFor(service, 23);
    expect(downloads.findDownload(id)?.status).toBe("downloading");
    await pollFor(service, 1);
    expect(downloads.findDownload(id)?.status).toBe("failed");
    await service.poll();
    expect(downloads.findDownload(id)?.status).toBe("failed");
  });

  test("a slow download that still moves is not stalled", async () => {
    const torrent = { progress: 0.5 };
    const { service, downloads, add } = boot(torrent);
    const id = add("downloading");
    await service.poll();
    await pollFor(service, 23);
    torrent.progress = 0.5001;
    await pollFor(service, 23);

    expect(downloads.findDownload(id)?.status).toBe("downloading");
  });
});
