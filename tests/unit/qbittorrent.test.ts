import { afterEach, describe, expect, test } from "bun:test";
import { createQbittorrentAdapter } from "../../src/core/downloads/qbittorrent";

interface ServerLike {
  port: number;
  stop: () => void;
}

let server: ServerLike | null = null;

afterEach(() => {
  if (server !== null) {
    server.stop();
    server = null;
  }
});

function startFakeQbittorrent(handler: (request: Request) => Response): number {
  const instance = Bun.serve({
    port: 0,
    async fetch(request) {
      return handler(request);
    },
  }) as ServerLike;
  server = instance;
  return instance.port;
}

describe("qBittorrent adapter", () => {
  test("logs in and adds a torrent", async () => {
    let loggedIn = false;
    let added = false;

    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        loggedIn = true;
        return new Response("Ok.", {
          headers: { "set-cookie": "SID=abc123; Path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/add") {
        added = true;
        return new Response("hash-xyz", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "secret",
    });

    await adapter.login();
    expect(loggedIn).toBe(true);

    const hash = await adapter.addTorrent({
      urls: "magnet:?xt=urn:btih:abc",
      category: "cevarr",
      savePath: null,
    });
    expect(added).toBe(true);
    expect(hash).toBe("hash-xyz");
  });

  test("lists torrents", async () => {
    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", {
          headers: { "set-cookie": "SID=abc123; Path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/info") {
        return new Response(
          JSON.stringify([
            {
              hash: "hash-1",
              name: "Test Release",
              state: "downloading",
              progress: 0.5,
              size: 1000,
              save_path: "/downloads",
              category: "cevarr",
              completed_on: 0,
            },
          ]),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "secret",
    });

    const torrents = await adapter.listTorrents();
    expect(torrents).toHaveLength(1);
    expect(torrents.at(0)?.hash).toBe("hash-1");
    expect(torrents.at(0)?.name).toBe("Test Release");
    expect(torrents.at(0)?.progress).toBe(0.5);
    expect(torrents.at(0)?.completedOn).toBeNull();
  });

  test("login failure throws", async () => {
    const listenPort = startFakeQbittorrent(() => new Response("Unauthorized", { status: 401 }));

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "wrong",
    });

    let caught: Error | null = null;
    try {
      await adapter.login();
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught?.message).toMatch(/login failed/u);
  });

  test("add torrent failure throws", async () => {
    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", {
          headers: { "set-cookie": "SID=abc123; Path=/" },
        });
      }
      return new Response("Invalid magnet", { status: 400 });
    });

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "secret",
    });

    let caught: Error | null = null;
    try {
      await adapter.addTorrent({
        urls: "not-a-magnet",
        category: "cevarr",
        savePath: null,
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught?.message).toMatch(/add failed/u);
  });
});
