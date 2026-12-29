import { afterEach, describe, expect, test } from "bun:test";
import { createSettingsService } from "../../src/core";
import { changedFolders } from "../../src/core/media-servers/paths";
import { plexAdapter } from "../../src/core/media-servers/plex";
import { createMediaServerService } from "../../src/core/media-servers/service";
import type { MediaServerService } from "../../src/core/media-servers/service";
import { MEDIA_SERVER_SETTINGS, mediaServerKeys } from "../../src/core/media-servers/settings";
import type { SettingsService } from "../../src/core/settings";
import { mediaServerRoutes } from "../../src/ui/routes/media-server-routes";
import { createSubtitleLibrary } from "../fixtures/subtitles";

const KEY = "test-key";
const KEYS = mediaServerKeys("plex");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

function serve(answer: (request: Request, url: URL) => Response): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => answer(request, new URL(request.url)),
  });
  cleanups.push(async () => server.stop(true));
  return `http://127.0.0.1:${String(server.port)}`;
}

interface Harness {
  readonly settings: SettingsService;
  readonly service: MediaServerService;
  readonly address: string;
  /** Scans asked for, as the path and query. */
  readonly scans: string[];
  /** What plex.tv was asked, with the client id. */
  readonly account: string[];
  /** The token plex.tv gives, once the admin agreed. */
  readonly grant: (token: string) => void;
  readonly send: (path: string, form?: Record<string, string>) => Promise<Response>;
}

/** A Plex server and plex.tv, answering as version 1.43.6 and the live service did. */
function boot(): Harness {
  const scans: string[] = [];
  const account: string[] = [];
  let granted: string | null = null;
  const address = serve((request, { pathname, search }) => {
    if (pathname === "/identity") {
      return Response.json({ MediaContainer: { size: 0, version: "1.43.6.11212-fa660d0cd" } });
    }
    if (request.headers.get("x-plex-token") !== KEY) {
      return new Response("", { status: 401 });
    }
    if (pathname === "/library/sections") {
      return Response.json({
        MediaContainer: {
          size: 2,
          Directory: [
            { key: "1", title: "Movies", Location: [{ id: 1, path: "/media/movies" }] },
            { key: "2", title: "TV", Location: [{ id: 2, path: "/media/tv" }] },
          ],
        },
      });
    }
    scans.push(`${pathname}${decodeURIComponent(search)}`);
    return new Response("");
  });
  const accountUrl = serve((request, { pathname }) => {
    account.push(`${request.method} ${pathname}`);
    return request.method === "POST"
      ? Response.json({ id: 42, code: "strong-code", authToken: null }, { status: 201 })
      : Response.json({ id: 42, code: "strong-code", authToken: granted });
  });
  const { db, logger, close } = createSubtitleLibrary();
  cleanups.push(close);
  const settings = createSettingsService(db, MEDIA_SERVER_SETTINGS);
  const adapter = plexAdapter(accountUrl);
  const service = createMediaServerService({
    adapter,
    settings,
    logger,
    importFolders: () => [],
    gatherMs: 10,
  });
  cleanups.push(service.stop);
  const app = mediaServerRoutes({ settings }, [{ adapter, service }]);
  return {
    settings,
    service,
    address,
    scans,
    account,
    grant: (token) => {
      granted = token;
    },
    send: async (path, form) =>
      app.handle(
        new Request(`http://cevarr.test${path}`, {
          headers: { host: "cevarr.test", "x-forwarded-proto": "https" },
          ...(form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) }),
        }),
      ),
  };
}

function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.getSetCookie().join(";"));
}

describe("signing in with Plex", () => {
  test("sends the browser to Plex and back, then connects", async () => {
    const { send, settings, address, account, grant } = boot();
    const before = await send("/media-servers");
    const form = await before.text();
    expect(account).toEqual([]);

    const begun = await send("/media-servers/plex/sign-in", { baseUrl: address });
    const target = begun.headers.get("refresh") ?? "";
    const query = new URLSearchParams(target.split("#?", 2)[1]);
    grant(KEY);
    const back = await send("/media-servers/plex/signed-in");
    const after = await send("/media-servers");
    const html = await after.text();

    expect(form).toContain("Sign in with Plex");
    expect(form).not.toContain('name="apiKey"');
    expect(target).toStartWith("0; url=https://app.plex.tv/auth#?");
    expect(Object.fromEntries(query)).toEqual({
      clientID: settings.get(KEYS.clientId) ?? "",
      code: "strong-code",
      forwardUrl: "https://cevarr.test/media-servers/plex/signed-in",
      "context[device][product]": "Cevarr",
    });
    expect(flashOf(back)).toContain("Connected to Plex 1.43.6.11212. Libraries: Movies, TV.");
    expect(html).toContain("Sign in again");
    expect(html).not.toContain(KEY);
  });

  test("saves nothing until Plex confirms it", async () => {
    const { send, settings, address } = boot();

    const unasked = await send("/media-servers/plex/signed-in");
    await send("/media-servers/plex/sign-in", { baseUrl: address });
    const refused = await send("/media-servers/plex/signed-in");
    const noAddress = await send("/media-servers/plex/sign-in", { baseUrl: "" });

    expect(flashOf(unasked)).toContain("Start the sign-in with Plex again.");
    expect(flashOf(refused)).toContain("Plex has not confirmed it.");
    expect(flashOf(noAddress)).toContain("The address must look like http://plex:32400.");
    expect(settings.get(KEYS.baseUrl)).toBe("");
    expect(settings.getSecret(KEYS.apiKey) ?? "").toBe("");
  });

  test("says when the server refuses the account", async () => {
    const { send, address, grant } = boot();
    grant("someone-else");
    await send("/media-servers/plex/sign-in", { baseUrl: address });

    const back = await send("/media-servers/plex/signed-in");

    expect(flashOf(back)).toContain("Plex did not accept the sign-in.");
  });
});

async function scansFor(paths: readonly string[]): Promise<readonly string[]> {
  const { settings, service, address, scans } = boot();
  settings.set(KEYS.baseUrl, address);
  settings.set(KEYS.apiKey, KEY);
  service.changed(paths);
  const deadline = Date.now() + 3000;
  while (service.status().pending && Date.now() < deadline) {
    // eslint-disable-next-line eslint/no-await-in-loop -- polling
    await Bun.sleep(5);
  }
  return scans;
}

describe("scanning", () => {
  test("is limited to the folders with changes", async () => {
    const scans = await scansFor(["/media/movies/A & B/A.mkv", "/media/movies/A & B/A.en.srt"]);

    expect(scans).toEqual(["/library/sections/1/refresh?path=/media/movies/A & B"]);
  });

  test("takes in every library when Plex knows a file by another path", async () => {
    const scans = await scansFor(["/media/movies/A/A.mkv", "/data/tv/S/S01E01.mkv"]);

    expect(scans).toEqual(["/library/sections/1/refresh", "/library/sections/2/refresh"]);
  });

  test("covers the whole library when many folders changed", () => {
    const movies = { id: "1", name: "Movies", folders: ["/media/movies"] };
    const paths = Array.from({ length: 21 }, (_, i) => `/media/movies/${String(i)}/a.mkv`);

    expect(changedFolders(movies, [movies], paths)).toEqual([]);
    expect(changedFolders(movies, [movies], paths.slice(1))).toHaveLength(20);
  });
});
