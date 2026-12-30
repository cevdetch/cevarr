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

    const hash = await adapter.add({
      link: "magnet:?xt=urn:btih:abc",
      category: "cevarr",
      savePath: null,
    });
    expect(added).toBe(true);
    expect(hash).toBe("abc");
  });

  test("uses the qBittorrent 5 port-scoped session cookie", async () => {
    let sentCookie = "";
    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("", {
          status: 204,
          headers: { "set-cookie": "QBT_SID_9999=abc123; HttpOnly; path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/add") {
        sentCookie = request.headers.get("cookie") ?? "";
        return new Response("", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "secret",
    });

    const hash = await adapter.add({
      link: "magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01",
      category: "movies",
      savePath: null,
    });

    expect(hash).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(sentCookie).toBe("QBT_SID_9999=abc123");
  });

  test("resolves a .torrent hash by name after adding", async () => {
    let addCount = 0;
    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", {
          headers: { "set-cookie": "SID=abc123; Path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/add") {
        addCount += 1;
        return new Response("Ok.", { status: 200 });
      }
      if (url.pathname === "/api/v2/torrents/info") {
        return new Response(
          JSON.stringify([
            {
              hash: "abcdef0123456789abcdef0123456789abcdef01",
              name: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
              state: "downloading",
              progress: 0,
              size: 1000,
              save_path: "/downloads/movies",
              category: "movies",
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

    const hash = await adapter.add({
      link: "http://indexer.test/download/123.torrent",
      category: "movies",
      savePath: null,
      expectedName: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
    });
    expect(addCount).toBe(1);
    expect(hash).toBe("abcdef0123456789abcdef0123456789abcdef01");
  });

  test("treats a Fails response as an add failure", async () => {
    const listenPort = startFakeQbittorrent((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", {
          headers: { "set-cookie": "SID=abc123; Path=/" },
        });
      }
      if (url.pathname === "/api/v2/torrents/add") {
        return new Response("Fails.", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const adapter = createQbittorrentAdapter({
      baseUrl: `http://localhost:${listenPort}`,
      username: "admin",
      password: "secret",
    });

    let caught: Error | null = null;
    try {
      await adapter.add({
        link: "http://indexer.test/download/123.torrent",
        category: "movies",
        savePath: null,
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught?.message).toMatch(/add failed/u);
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
              eta: 754,
            },
            { hash: "hash-2", name: "No Peers", state: "stalledDL", progress: 0, eta: 8_640_000 },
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

    const torrents = await adapter.list();
    expect(torrents).toHaveLength(2);
    expect(torrents.map(({ secondsLeft }) => secondsLeft)).toEqual([754, undefined]);
    expect(torrents.at(0)?.id).toBe("hash-1");
    expect(torrents.at(0)?.name).toBe("Test Release");
    expect(torrents.at(0)?.progress).toBe(0.5);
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
      await adapter.add({
        link: "not-a-magnet",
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
