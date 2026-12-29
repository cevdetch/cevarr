import { afterEach, describe, expect, test } from "bun:test";
import { createLibraryRepository, createSettingsService } from "../../src/core";
import { createEventBus } from "../../src/core/events";
import { audiobookshelf as adapter } from "../../src/core/media-servers/audiobookshelf";
import { createMediaServers } from "../../src/core/media-servers/servers";
import { MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import { createMediaServerService } from "../../src/core/media-servers/service";
import type { MediaServerService } from "../../src/core/media-servers/service";
import { mediaServerRoutes } from "../../src/ui/routes/media-server-routes";
import { createSubtitleLibrary } from "../fixtures/subtitles";

const KEY = "header.payload.signature";
const SETTING_KEYS = mediaServerKeys("audiobookshelf");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface FakeServer {
  readonly url: string;
  /** Ids of the libraries scanned, in order. */
  readonly scanned: string[];
  /** Every request as method and path. */
  readonly requests: string[];
  status: number;
  userType: string;
}

const ITEMS: Readonly<Record<string, readonly unknown[]>> = {
  e1: [
    { id: "ebook-item", path: "/media/ebooks/Jane Doe/Book", relPath: "Jane Doe/Book" },
    { id: "gone", path: "/media/ebooks/Jane Doe/Gone", relPath: "Jane Doe/Gone", isMissing: true },
  ],
  a1: [
    { id: "audio-item", path: "/elsewhere/Jane Doe/Book", relPath: "Jane Doe/Book" },
    { id: "only-audio", path: "/elsewhere/Jane Doe/Heard", relPath: "Jane Doe/Heard" },
  ],
};

function library(
  id: string,
  { name, folder, mediaType = "book" }: { name: string; folder: string; mediaType?: string },
): unknown {
  return { id, name, mediaType, folders: [{ id: `${id}-folder`, fullPath: folder }] };
}

function startServer(): FakeServer {
  const fake = {
    url: "",
    scanned: [] as string[],
    requests: [] as string[],
    status: 200,
    userType: "admin",
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      const { pathname } = new URL(request.url);
      fake.requests.push(`${request.method} ${pathname}`);
      if (fake.status !== 200) {
        return new Response("", { status: fake.status, headers: { location: "/elsewhere" } });
      }
      if (pathname === "/status") {
        return Response.json({ app: "audiobookshelf", serverVersion: "3.0.1", isInit: true });
      }
      if (request.headers.get("authorization") !== `Bearer ${KEY}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (pathname === "/api/authorize") {
        return Response.json({ user: { type: fake.userType } });
      }
      if (pathname === "/api/libraries") {
        return Response.json({
          libraries: [
            library("e1", { name: "Ebooks", folder: "/media/ebooks" }),
            library("a1", { name: "Audiobooks", folder: "/media/audiobooks/" }),
            library("p1", { name: "Podcasts", folder: "/media/podcasts", mediaType: "podcast" }),
          ],
        });
      }
      const [id = "", action] = pathname.replace("/api/libraries/", "").split("/");
      if (action === "items") {
        return Response.json({ results: ITEMS[id] ?? [] });
      }
      if (action !== "scan" || request.method !== "POST") {
        return new Response("", { status: 404 });
      }
      if (fake.userType !== "admin") {
        return new Response("Forbidden", { status: 403 });
      }
      fake.scanned.push(id);
      return new Response("OK");
    },
  });
  cleanups.push(async () => server.stop(true));
  fake.url = `http://127.0.0.1:${String(server.port)}`;
  return fake;
}

interface Harness {
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly service: MediaServerService;
  readonly server: FakeServer;
  readonly send: (url: string, form?: Record<string, string>) => Promise<Response>;
}

function boot({ connected = true }: { readonly connected?: boolean } = {}): Harness {
  const server = startServer();
  const fixture = createSubtitleLibrary();
  cleanups.push(fixture.close);
  const settings = createSettingsService(fixture.db, MEDIA_SERVER_SETTINGS);
  if (connected) {
    settings.set(SETTING_KEYS.baseUrl, server.url);
    settings.set(SETTING_KEYS.apiKey, KEY);
  }
  const service = createMediaServerService({
    adapter,
    settings,
    logger: fixture.logger,
    importFolders: () => ["/media/ebooks", "/media/movies"],
    gatherMs: 20,
    firstRetryMs: 20,
  });
  cleanups.push(service.stop);
  const app = mediaServerRoutes({ settings }, [{ adapter, service }]);
  return {
    settings,
    service,
    server,
    send: async (url, form) =>
      app.handle(
        new Request(
          `http://localhost${url}`,
          form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) },
        ),
      ),
  };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error("waited too long");
    }
    // eslint-disable-next-line eslint/no-await-in-loop -- polling
    await Bun.sleep(5);
  }
}

function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.getSetCookie().join(";"));
}

describe("scanning Audiobookshelf", () => {
  test("changes close together share one scan of the libraries that hold them", async () => {
    const { service, server } = boot();

    service.changed(["/media/audiobooks/Jane Doe/Book/1.mp3"]);
    service.changed(["/media/audiobooks/Jane Doe/Book/2.mp3", "/media/movies/A/A.mkv"]);
    await until(() => !service.status().pending);

    expect(server.scanned).toEqual(["a1"]);
    expect(service.status().lastScan?.libraries).toEqual(["Audiobooks"]);
  });

  test("files outside its libraries scan nothing", async () => {
    const { service, server } = boot();

    service.changed(["/media/movies/A/A.mkv", "/media/ebooks-old/a.epub"]);
    await until(() => !service.status().pending);

    expect(server.scanned).toEqual([]);
    expect(service.status().error).toBeNull();
  });

  test("a key that may not scan is remembered as watcher only", async () => {
    const { service, server } = boot();
    server.userType = "user";

    service.changed(["/media/ebooks/Jane Doe/Book/a.epub"]);
    await until(() => !service.status().pending);
    const asked = server.requests.length;
    service.changed(["/media/ebooks/Jane Doe/Book/b.epub"]);

    expect(service.status()).toMatchObject({ watcherOnly: true, pending: false, error: null });
    expect(server.requests).toHaveLength(asked);
  });

  test("a change is kept while the server is down and sent once it is back", async () => {
    const { service, server } = boot();
    server.status = 503;

    service.changed(["/media/ebooks/Jane Doe/Book/a.epub"]);
    await until(() => service.status().error !== null);
    expect(service.status()).toMatchObject({ pending: true, lastScan: null });
    server.status = 200;
    await until(() => !service.status().pending);

    expect(server.scanned).toEqual(["e1"]);
    expect(service.status().error).toBeNull();
  });

  test("nothing is kept without a connection, and nothing is sent after stopping", async () => {
    const without = boot({ connected: false });
    without.service.changed(["/media/ebooks/a.epub"]);
    const stopped = boot();
    stopped.service.changed(["/media/ebooks/a.epub"]);
    stopped.service.stop();
    await Bun.sleep(60);

    expect(without.service.status()).toMatchObject({ configured: false, pending: false });
    expect(stopped.server.requests).toEqual([]);
  });
});

describe("the item page of a library path", () => {
  test("is found for a book folder and for a file in it", async () => {
    const { service, server } = boot();

    await expect(service.itemPage("/media/ebooks/Jane Doe/Book")).resolves.toBe(
      `${server.url}/item/ebook-item`,
    );
    await expect(service.itemPage("/media/ebooks/Jane Doe/Book/a.epub")).resolves.toBe(
      `${server.url}/item/ebook-item`,
    );
    expect(server.requests.filter((request) => request.endsWith("/items"))).toHaveLength(2);
  });

  test("falls back to the path below the import folder when only one item fits", async () => {
    const server = startServer();
    const fixture = createSubtitleLibrary();
    cleanups.push(fixture.close);
    const settings = createSettingsService(fixture.db, MEDIA_SERVER_SETTINGS);
    settings.set(SETTING_KEYS.baseUrl, server.url);
    settings.set(SETTING_KEYS.apiKey, KEY);
    const service = createMediaServerService({
      adapter,
      settings,
      logger: fixture.logger,
      importFolders: () => ["/data/audio"],
    });

    await expect(service.itemPage("/data/audio/Jane Doe/Heard/1.mp3")).resolves.toBe(
      `${server.url}/item/only-audio`,
    );
    await expect(service.itemPage("/data/audio/Jane Doe/Book")).resolves.toBeNull();
  });

  test("is none for a missing item, an unknown path or a server that is down", async () => {
    const { service, server } = boot();

    await expect(service.itemPage("/media/ebooks/Jane Doe/Gone")).resolves.toBeNull();
    await expect(service.itemPage("/media/ebooks/Nobody/Nothing")).resolves.toBeNull();
    const fresh = boot();
    fresh.server.status = 503;

    await expect(fresh.service.itemPage("/media/ebooks/Jane Doe/Book")).resolves.toBeNull();
    expect(server.scanned).toEqual([]);
  });
});

describe("the Audiobookshelf page", () => {
  test("names the version and book libraries, warns about folders, and hides the key", async () => {
    const { send, settings, server } = boot({ connected: false });

    const saved = await send("/media-servers/audiobookshelf", {
      baseUrl: `${server.url}/`,
      apiKey: KEY,
    });
    const kept = await send("/media-servers/audiobookshelf", { baseUrl: server.url, apiKey: "" });
    const shown = await send("/media-servers");
    const html = await shown.text();

    expect(flashOf(saved)).toContain("Connected to Audiobookshelf 3.0.1.");
    expect(flashOf(kept)).toContain("Connected to Audiobookshelf 3.0.1.");
    expect(settings.get(SETTING_KEYS.baseUrl)).toBe(server.url);
    expect(html).toContain("Ebooks");
    expect(html).toContain("Cevarr does not import to /media/audiobooks.");
    expect(html).not.toContain("Cevarr does not import to /media/ebooks.");
    expect(html).not.toContain("Podcasts");
    expect(html).not.toContain("cannot ask it to look at once");
    expect(html).not.toContain(KEY);
  });

  test("warns when the key's user is not an admin", async () => {
    const { send, server, service } = boot();
    server.userType = "user";

    await send("/media-servers/audiobookshelf/test", {});
    const shown = await send("/media-servers");

    await expect(shown.text()).resolves.toContain(
      "Audiobookshelf finds new files by itself; Cevarr cannot ask it to look at once",
    );
    service.changed(["/media/ebooks/a.epub"]);
    expect(service.status().pending).toBeFalse();
  });

  test("says what is wrong with the connection", async () => {
    const { send, server } = boot({ connected: false });

    const wrongKey = await send("/media-servers/audiobookshelf", {
      baseUrl: server.url,
      apiKey: "wrong",
    });
    server.status = 302;
    const redirected = await send("/media-servers/audiobookshelf", { baseUrl: server.url });
    const unreachable = await send("/media-servers/audiobookshelf", {
      baseUrl: "http://127.0.0.1:1",
    });

    expect(flashOf(wrongKey)).toContain("did not accept the API key");
    expect(flashOf(redirected)).toContain("leads to another one");
    expect(flashOf(unreachable)).toContain("could not be reached");
  });

  test.each([
    { baseUrl: "audiobookshelf:80", apiKey: KEY },
    { baseUrl: "http://audiobookshelf", apiKey: "a b" },
  ])("refuses $baseUrl with $apiKey", async (form) => {
    const { send, settings } = boot({ connected: false });

    const response = await send("/media-servers/audiobookshelf", form);

    expect(flashOf(response)).toContain("Not saved.");
    expect(settings.get(SETTING_KEYS.baseUrl)).toBe("");
  });
});

describe("what reaches Audiobookshelf", () => {
  test("it is asked for a scan after an import and a deletion in its libraries", async () => {
    const server = startServer();
    const bus = createEventBus();
    const fixture = createSubtitleLibrary(bus.publish);
    cleanups.push(fixture.close);
    createLibraryRepository(fixture.db).addRootFolder("movies", "/media/x");
    const settings = createSettingsService(fixture.db, MEDIA_SERVER_SETTINGS);
    settings.set(SETTING_KEYS.baseUrl, server.url);
    settings.set(SETTING_KEYS.apiKey, KEY);
    const servers = createMediaServers({
      db: fixture.db,
      logger: fixture.logger,
      settings,
      bus,
      modules: ["movies", "tv", "music", "books"],
    });
    cleanups.push(servers.stop);

    bus.publish("media.deleted", { itemId: 1, paths: ["/media/ebooks/Jane Doe/Book/a.epub"] });
    const page = await mediaServerRoutes({ settings }, servers.list).handle(
      new Request("http://localhost/media-servers"),
    );

    await expect(page.text()).resolves.toContain(">Scanning<");
  });
});
