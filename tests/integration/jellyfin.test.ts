import { afterEach, describe, expect, test } from "bun:test";
import { createSettingsService } from "../../src/core";
import { connectModuleEvents, createEventBus } from "../../src/core/events";
import { librariesOf } from "../../src/core/media-servers/paths";
import { createMediaServerService } from "../../src/core/media-servers/service";
import type { MediaServerService } from "../../src/core/media-servers/service";
import type { ModuleContext } from "../../src/core/modules";
import { jellyfinModule, stopJellyfin } from "../../src/modules/jellyfin";
import { jellyfinRoutes } from "../../src/modules/jellyfin/routes";
import { jellyfin as adapter } from "../../src/modules/jellyfin/adapter";
import { JELLYFIN_SETTINGS, SETTING_KEYS } from "../../src/modules/jellyfin/settings";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import { createFakeProvider, createSubtitleLibrary, videoOf } from "../fixtures/subtitles";

const KEY = "test-key";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface FakeJellyfin {
  readonly url: string;
  /** Ids of the libraries refreshed, in order. */
  readonly refreshed: string[];
  status: number;
}

function startJellyfin(): FakeJellyfin {
  const fake = { url: "", refreshed: [] as string[], status: 200 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (fake.status !== 200) {
        return new Response("", { status: fake.status, headers: { location: "/elsewhere" } });
      }
      if (request.headers.get("authorization") !== `MediaBrowser Token="${KEY}"`) {
        return new Response("", { status: 401 });
      }
      const { pathname } = new URL(request.url);
      if (pathname === "/Library/VirtualFolders") {
        return Response.json([
          { Name: "Movies", ItemId: "m1", Locations: ["/media/movies/"] },
          { Name: "Shows", ItemId: "t1", Locations: ["/media/tv"] },
        ]);
      }
      const id = /^\/Items\/(?<id>\w+)\/Refresh$/u.exec(pathname)?.groups?.id;
      if (id === undefined || request.method !== "POST") {
        return new Response("", { status: 404 });
      }
      fake.refreshed.push(id);
      return new Response(null, { status: 204 });
    },
  });
  cleanups.push(async () => server.stop(true));
  fake.url = `http://127.0.0.1:${String(server.port)}`;
  return fake;
}

interface Harness {
  readonly library: ReturnType<typeof createSubtitleLibrary>;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly service: MediaServerService;
  readonly jellyfin: FakeJellyfin;
  readonly send: (url: string, form?: Record<string, string>) => Promise<Response>;
}

function boot({ connected = true }: { readonly connected?: boolean } = {}): Harness {
  const jellyfin = startJellyfin();
  const library = createSubtitleLibrary();
  cleanups.push(library.close);
  const settings = createSettingsService(library.db, JELLYFIN_SETTINGS);
  if (connected) {
    settings.set(SETTING_KEYS.baseUrl, jellyfin.url);
    settings.set(SETTING_KEYS.apiKey, KEY);
  }
  const service = createMediaServerService({
    adapter,
    settings,
    logger: library.logger,
    importFolders: () => [],
    gatherMs: 20,
    firstRetryMs: 20,
  });
  cleanups.push(service.stop);
  const app = jellyfinRoutes({ settings }, service);
  return {
    library,
    settings,
    service,
    jellyfin,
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

describe("which libraries are refreshed", () => {
  const movies = { id: "m1", name: "Movies", folders: ["/media/movies/"] };
  const shows = { id: "t1", name: "Shows", folders: ["/media/tv"] };

  test("the one that holds the file", () => {
    expect(librariesOf([movies, shows], ["/media/tv/Show/S01E01.mkv"], "all")).toEqual([shows]);
    expect(librariesOf([movies, shows], ["/media/movies/A/A.mkv"], "all")).toEqual([movies]);
  });

  test("all or none of them when the file is in none, as the server wants it", () => {
    const paths = ["/media/tv-old/a.mkv"];
    expect(librariesOf([movies, shows], paths, "all")).toEqual([movies, shows]);
    expect(librariesOf([movies, shows], paths, "none")).toEqual([]);
  });
});

describe("refreshing Jellyfin", () => {
  test("changes close together share one refresh", async () => {
    const { service, jellyfin } = boot();

    service.changed(["/media/movies/A/A.mkv"]);
    service.changed(["/media/movies/A/A.en.srt", "/media/movies/B/B.mkv"]);
    await until(() => !service.status().pending);

    expect(jellyfin.refreshed).toEqual(["m1"]);
    expect(service.status().lastScan?.libraries).toEqual(["Movies"]);
  });

  test("a change is kept while Jellyfin is down and sent once it is back", async () => {
    const { service, jellyfin } = boot();
    jellyfin.status = 503;

    service.changed(["/media/tv/Show/S01E01.mkv"]);
    await until(() => service.status().error !== null);
    expect(service.status()).toMatchObject({ pending: true, lastScan: null });
    jellyfin.status = 200;
    await until(() => !service.status().pending);

    expect(jellyfin.refreshed).toEqual(["t1"]);
    expect(service.status().error).toBeNull();
  });

  test("nothing is kept without a connection", () => {
    const { service } = boot({ connected: false });

    service.changed(["/media/movies/A/A.mkv"]);

    expect(service.status()).toMatchObject({ configured: false, pending: false });
  });
});

describe("the Jellyfin page", () => {
  test("saves, connects and refreshes, and never shows the key", async () => {
    const { send, settings, jellyfin } = boot({ connected: false });

    const saved = await send("/jellyfin", { baseUrl: `${jellyfin.url}/`, apiKey: KEY });
    const refreshed = await send("/jellyfin/refresh", {});
    const kept = await send("/jellyfin", { baseUrl: jellyfin.url, apiKey: "" });
    const shown = await send("/jellyfin");
    const html = await shown.text();

    expect(flashOf(saved)).toContain("Libraries: Movies, Shows.");
    expect(settings.get(SETTING_KEYS.baseUrl)).toBe(jellyfin.url);
    expect(flashOf(refreshed)).toContain("Jellyfin is refreshing Movies, Shows.");
    expect(jellyfin.refreshed).toEqual(["m1", "t1"]);
    expect(flashOf(kept)).toContain("Connected to Jellyfin.");
    expect(html).not.toContain(KEY);
  });

  test("says what is wrong with the connection", async () => {
    const { send, jellyfin } = boot({ connected: false });

    const wrongKey = await send("/jellyfin", { baseUrl: jellyfin.url, apiKey: "wrong" });
    jellyfin.status = 302;
    const redirected = await send("/jellyfin", { baseUrl: jellyfin.url });
    const unreachable = await send("/jellyfin", { baseUrl: "http://127.0.0.1:1" });

    expect(flashOf(wrongKey)).toContain("did not accept the API key");
    expect(flashOf(redirected)).toContain("leads to another one");
    expect(flashOf(unreachable)).toContain("could not be reached");
  });

  test.each([
    { baseUrl: "jellyfin:8096", apiKey: KEY },
    { baseUrl: "file:///etc/passwd", apiKey: KEY },
    { baseUrl: "http://jellyfin:8096", apiKey: 'a", X="b' },
  ])("refuses $baseUrl with $apiKey", async (form) => {
    const { send, settings } = boot({ connected: false });

    const response = await send("/jellyfin", form);

    expect(flashOf(response)).toContain("Not saved.");
    expect(settings.get(SETTING_KEYS.baseUrl)).toBe("");
  });
});

describe("what reaches Jellyfin", () => {
  test("subtitles written and removed are published with their paths", async () => {
    const published: { event: string; payload: unknown }[] = [];
    const library = createSubtitleLibrary();
    cleanups.push(library.close);
    const service = createSubtitleService({
      ...library,
      provider: createFakeProvider(),
      publish: (event, payload) => {
        published.push({ event, payload });
      },
    });
    cleanups.push(service.stop);
    library.wishLanguages("en");
    const itemId = library.addMovie("Arrival");
    const video = await library.importVideo(itemId);
    const { id } = videoOf(library.db, itemId);

    await service.runSearch();
    const [own] = service.repository.findSubtitleFiles(video);
    await service.removeAndBlock(id, own?.id ?? 0);

    const change = { event: "subtitles.changed", payload: { itemId, paths: [own?.path] } };
    expect(own?.path).toEndWith(".en.srt");
    expect(published).toEqual([change, change]);
  });

  test("the module refreshes after an import, a deletion and a new subtitle", async () => {
    const bus = createEventBus();
    const library = createSubtitleLibrary(bus.publish);
    cleanups.push(library.close);
    const settings = createSettingsService(library.db, JELLYFIN_SETTINGS);
    settings.set(SETTING_KEYS.baseUrl, "http://127.0.0.1:1");
    settings.set(SETTING_KEYS.apiKey, KEY);
    const context = {
      db: library.db,
      logger: library.logger,
      settings,
    } as unknown as ModuleContext;
    connectModuleEvents({ bus, modules: [jellyfinModule], context });
    cleanups.push(() => {
      stopJellyfin(library.db);
    });
    const page = async (): Promise<string> => {
      const response = await jellyfinModule
        .routes(context)
        .handle(new Request("http://localhost/jellyfin"));
      return response.text();
    };

    const before = page();
    await library.importVideo(library.addMovie("Arrival"));
    const after = page();

    return Promise.all([
      expect(before).resolves.not.toContain(">Refreshing<"),
      expect(after).resolves.toContain(">Refreshing<"),
    ]);
  });
});
