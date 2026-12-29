import { afterEach, describe, expect, test } from "bun:test";
import { createSettingsService } from "../../src/core";
import { createEventBus } from "../../src/core/events";
import { createMediaServers } from "../../src/core/media-servers/servers";
import { adoptFormerModules, MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import type { SettingsService } from "../../src/core/settings";
import { mediaServerRoutes } from "../../src/ui/routes/media-server-routes";
import { createSubtitleLibrary } from "../fixtures/subtitles";

const KEYS = mediaServerKeys("jellyfin");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface Harness {
  readonly settings: SettingsService;
  readonly publish: ReturnType<typeof createEventBus>["publish"];
  readonly jellyfin: ReturnType<typeof createMediaServers>["list"][number]["service"];
  /** Requests that reached the server. */
  readonly requests: string[];
  readonly addRootFolder: (module: string, path: string) => void;
  readonly send: (url: string, form?: Record<string, string>) => Promise<Response>;
}

/** Both servers, with Jellyfin connected to one that never answers a scan. */
function boot(
  modules: readonly string[] = ["movies", "books"],
  composeProfiles: readonly string[] | null = null,
): Harness {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      requests.push(new URL(request.url).pathname);
      return Response.json([{ Name: "Movies", ItemId: "m1", Locations: ["/media/movies"] }]);
    },
  });
  cleanups.push(async () => server.stop(true));
  const { db, library, logger, close } = createSubtitleLibrary();
  cleanups.push(close);
  const settings = createSettingsService(db, MEDIA_SERVER_SETTINGS);
  settings.set(KEYS.baseUrl, `http://127.0.0.1:${String(server.port)}`);
  settings.set(KEYS.apiKey, "test-key");
  const bus = createEventBus();
  const servers = createMediaServers({ db, settings, logger, bus, modules });
  cleanups.push(servers.stop);
  const [jellyfin] = servers.list;
  if (jellyfin === undefined) {
    throw new Error("expected Jellyfin first");
  }
  const app = mediaServerRoutes({ settings, composeProfiles }, servers.list);
  return {
    settings,
    publish: bus.publish,
    jellyfin: jellyfin.service,
    requests,
    addRootFolder: (module, path) => {
      library.addRootFolder(module, path);
    },
    send: async (url, form) =>
      app.handle(
        new Request(
          `http://localhost${url}`,
          form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) },
        ),
      ),
  };
}

function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.getSetCookie().join(";"));
}

const DELETED = { itemId: 1, paths: ["/media/movies/A/A.mkv"] };

describe("the switch of a media server", () => {
  test("off drops what is waiting, asks nothing and keeps the connection", async () => {
    const { send, jellyfin, publish, requests, settings } = boot();
    publish("media.deleted", DELETED);
    expect(jellyfin.status().pending).toBeTrue();

    const off = await send("/media-servers/jellyfin/enabled", { enabled: "false" });
    publish("media.deleted", DELETED);
    const scan = await send("/media-servers/jellyfin/scan", {});
    await send("/media-servers/jellyfin/test", {});
    const page = await send("/media-servers");

    expect(flashOf(off)).toContain("Jellyfin is off. Its address and key stay saved.");
    expect(flashOf(scan)).toContain("Jellyfin is off or not set up.");
    expect(jellyfin.status()).toMatchObject({ configured: true, on: false, pending: false });
    expect(requests).toEqual([]);
    expect(settings.get(KEYS.baseUrl)).toContain("127.0.0.1");
    await expect(page.text()).resolves.toContain(">Off<");
  });

  test("on again tests the connection", async () => {
    const { send, jellyfin } = boot();
    await send("/media-servers/jellyfin/enabled", { enabled: "false" });

    const on = await send("/media-servers/jellyfin/enabled", { enabled: "true" });

    expect(flashOf(on)).toContain("Connected to Jellyfin. Libraries: Movies.");
    expect(jellyfin.status().on).toBeTrue();
  });

  test("saving a connection switches the server on", async () => {
    const { send, jellyfin } = boot();
    await send("/media-servers/jellyfin/enabled", { enabled: "false" });

    await send("/media-servers/jellyfin", { baseUrl: "http://127.0.0.1:1", apiKey: "" });

    expect(jellyfin.status().on).toBeTrue();
  });

  test("a server without a connection offers no switch and no scan", async () => {
    const { send } = boot();

    const page = await send("/media-servers");
    const html = await page.text();

    expect(html).toContain("/media-servers/jellyfin/enabled");
    expect(html).toContain("/media-servers/jellyfin/scan");
    expect(html).not.toContain("/media-servers/audiobookshelf/enabled");
    expect(html).not.toContain("/media-servers/audiobookshelf/scan");
  });
});

describe("a change", () => {
  test("is not sent to a server that does not show the module of the files", () => {
    const { publish, jellyfin, addRootFolder } = boot();
    addRootFolder("ebooks", "/media/ebooks");

    publish("media.deleted", { itemId: 1, paths: ["/media/ebooks/A/A.epub"] });
    expect(jellyfin.status().pending).toBeFalse();

    // In no root folder, so it may be anything.
    publish("media.deleted", { itemId: 2, paths: ["/elsewhere/B.mkv"] });
    expect(jellyfin.status().pending).toBeTrue();
  });
});

test("a move to another library is sent to the servers", () => {
  const { publish, jellyfin } = boot();

  publish("media.moved", { itemId: 1, files: [{ from: "/media/movies/A/A.mkv", to: "/media/more/A/A.mkv" }] });

  expect(jellyfin.status().pending).toBeTrue();
});

describe("the servers on the page", () => {
  test("are those that show an active module", async () => {
    const { send } = boot(["music"]);

    const page = await send("/media-servers");
    const html = await page.text();
    const tried = await send("/media-servers/audiobookshelf/test", {});

    expect(html).toContain('id="jellyfin"');
    expect(html).not.toContain('id="audiobookshelf"');
    expect(tried.status).toBe(404);
  });

  test("have their address filled in when Compose starts them", async () => {
    const started = boot(["movies", "books"], ["movies", "books", "jellyfin"]);
    const elsewhere = boot();

    const [startedPage, elsewherePage] = await Promise.all([
      started.send("/media-servers"),
      elsewhere.send("/media-servers"),
    ]);
    const html = await startedPage.text();

    // Jellyfin keeps the address that is saved.
    expect(html).not.toContain('value="http://jellyfin:8096"');
    expect(html).toContain('value="http://audiobookshelf"');
    await expect(elsewherePage.text()).resolves.not.toContain('value="http://audiobookshelf"');
  });
});

describe("addresses", () => {
  test.each(["jellyfin", "audiobookshelf"])("the old page of %s leads to the new one", async (id) => {
    const { send } = boot();

    const response = await send(`/${id}`);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/media-servers#${id}`);
  });

  test("an unknown server is not found", async () => {
    const { send } = boot();

    const response = await send("/media-servers/kodi/test", {});

    expect(response.status).toBe(404);
  });
});

describe("servers that were modules", () => {
  test("keep the state the config file gave them", () => {
    const left = boot();
    adoptFormerModules(left.settings, ["movies"]);
    const listed = boot();
    adoptFormerModules(listed.settings, ["movies", "jellyfin"]);
    // Taking the id out of the file later changes nothing.
    adoptFormerModules(listed.settings, ["movies"]);

    expect(left.jellyfin.status().on).toBeFalse();
    expect(listed.jellyfin.status().on).toBeTrue();
  });

  test("are left alone without a saved connection", () => {
    const { settings } = boot();

    adoptFormerModules(settings, []);

    expect(settings.get(mediaServerKeys("audiobookshelf").enabled)).toBe("");
  });
});
