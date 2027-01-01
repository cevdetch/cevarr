import { afterEach, expect, test } from "bun:test";
import { emby } from "../../src/core/media-servers/emby";

const KEY = "test-key";
const servers: Bun.Server<undefined>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.stop(true)));
});

interface FakeEmbyOptions {
  readonly refreshed?: string[];
  readonly requests?: string[];
  readonly usersPages?: readonly (readonly unknown[])[];
  readonly usersTotal?: number;
  readonly itemsPages?: readonly (readonly unknown[])[];
  readonly itemsTotal?: number;
  readonly folders?: readonly string[];
}

/** Answers as Emby 4.10.3 does. */
function startEmby(options: FakeEmbyOptions = {}): string {
  const {
    refreshed = [],
    requests = [],
    usersPages = [],
    usersTotal,
    itemsPages = [],
    itemsTotal,
    folders = ["/media/movies"],
  } = options;
  let userCall = 0;
  let itemCall = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (request.headers.get("x-emby-token") !== KEY) {
        return new Response("Access token is invalid or expired.", { status: 401 });
      }
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/Library/VirtualFolders") {
        return Response.json([{ Name: "Movies", ItemId: "3", Locations: folders }]);
      }
      if (url.pathname === "/Users/Query") {
        const page = usersPages[userCall] ?? [];
        userCall += 1;
        const total = usersTotal ?? usersPages.reduce((sum, entry) => sum + entry.length, 0);
        return Response.json({ Items: page, TotalRecordCount: total });
      }
      if (/^\/Users\/[^/]+\/Items$/u.test(url.pathname)) {
        const page = itemsPages[itemCall] ?? [];
        itemCall += 1;
        const total = itemsTotal ?? itemsPages.reduce((sum, entry) => sum + entry.length, 0);
        return Response.json({ Items: page, TotalRecordCount: total });
      }
      refreshed.push(`${request.method} ${url.pathname}`);
      return new Response(null, { status: 204 });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${String(server.port)}`;
}

test("lists Emby's libraries and has one scanned", async () => {
  const refreshed: string[] = [];
  const connection = { baseUrl: startEmby({ refreshed }), apiKey: KEY };
  const client = emby.connect(connection, new AbortController().signal);

  await expect(client.libraries()).resolves.toEqual([{ id: "3", name: "Movies", folders: ["/media/movies"] }]);
  await expect(client.scan("3", [])).resolves.toBeTrue();

  expect(refreshed).toEqual(["POST /Items/3/Refresh"]);
});

test("names Emby when it refuses the key", async () => {
  const connection = { baseUrl: startEmby(), apiKey: "wrong" };
  const client = emby.connect(connection, new AbortController().signal);

  await expect(client.libraries()).rejects.toThrow("Emby did not accept the API key.");
});

test("paginates Emby /Users/Query with X-Emby-Token, filters disabled accounts, deduplicates, and sorts", async () => {
  const requests: string[] = [];
  const connection = {
    baseUrl: startEmby({
      requests,
      usersPages: [
        [
          { Id: "u-2", Name: "Zoe", Policy: { IsDisabled: false } },
          { Id: "u-dis", Name: "Disabled", Policy: { IsDisabled: true } },
        ],
        [
          { Id: "u-2", Name: "Zoe", Policy: { IsDisabled: false } },
          { Id: "u-1", Name: "Alice" },
        ],
      ],
      usersTotal: 4,
    }),
    apiKey: KEY,
  };
  const client = emby.connect(connection, new AbortController().signal);
  expect(emby.supportsWatched).toBeTrue();

  const accounts = await client.watched?.accounts();
  expect(accounts).toEqual([
    { id: "u-1", name: "Alice" },
    { id: "u-2", name: "Zoe" },
  ]);
  expect(requests).toEqual([
    "GET /Users/Query?IsDisabled=false&StartIndex=0&Limit=500",
    "GET /Users/Query?IsDisabled=false&StartIndex=2&Limit=500",
  ]);
});

test("reads Emby /Users/{userId}/Items with UserDataLastPlayedDate, MediaSources, pagination, and shared VirtualFolders", async () => {
  const requests: string[] = [];
  const connection = {
    baseUrl: startEmby({
      requests,
      folders: [String.raw`D:\Emby\Movies`],
      itemsPages: [
        [
          {
            Id: "10",
            Type: "Movie",
            Path: String.raw`D:\Emby\Movies\Dune\Dune.1080p.mkv`,
            MediaSources: [
              { Path: String.raw`D:\Emby\Movies\Dune\Dune.1080p.mkv` },
              { Path: String.raw`D:\Emby\Movies\Dune\Dune.2160p.mkv` },
            ],
            UserData: {
              Played: true,
              PlaybackPositionTicks: 0,
              LastPlayedDate: "2027-01-10T08:00:00.0000000Z",
            },
          },
        ],
        [
          {
            Id: "11",
            Type: "Movie",
            Path: String.raw`D:\Emby\Movies\MinDate\MinDate.mkv`,
            UserData: {
              Played: true,
              PlaybackPositionTicks: 0,
              LastPlayedDate: "0001-01-01T00:00:00.0000000Z",
            },
          },
        ],
      ],
      itemsTotal: 2,
    }),
    apiKey: KEY,
  };
  const client = emby.connect(connection, new AbortController().signal);
  const items = await client.watched?.itemsForAccount("user/a b");

  expect(items).toEqual([
    {
      path: String.raw`D:\Emby\Movies\Dune\Dune.1080p.mkv`,
      relPath: "Dune/Dune.1080p.mkv",
      played: true,
      inProgress: false,
      lastPlayedAt: "2027-01-10T08:00:00.000Z",
    },
    {
      path: String.raw`D:\Emby\Movies\Dune\Dune.2160p.mkv`,
      relPath: "Dune/Dune.2160p.mkv",
      played: true,
      inProgress: false,
      lastPlayedAt: "2027-01-10T08:00:00.000Z",
    },
    {
      path: String.raw`D:\Emby\Movies\MinDate\MinDate.mkv`,
      relPath: "MinDate/MinDate.mkv",
      played: true,
      inProgress: false,
      lastPlayedAt: null,
    },
  ]);
  expect(requests).toEqual([
    "GET /Library/VirtualFolders",
    "GET /Users/user%2Fa%20b/Items?Recursive=true&IncludeItemTypes=Movie%2CEpisode&EnableUserData=true&Fields=Path%2CMediaSources%2CAlternateMediaSources%2CUserDataLastPlayedDate&StartIndex=0&Limit=500&EnableTotalRecordCount=true",
    "GET /Users/user%2Fa%20b/Items?Recursive=true&IncludeItemTypes=Movie%2CEpisode&EnableUserData=true&Fields=Path%2CMediaSources%2CAlternateMediaSources%2CUserDataLastPlayedDate&StartIndex=1&Limit=500&EnableTotalRecordCount=true",
  ]);
});

test("enforces the exact Emby account pagination cap (accepts 20 pages, rejects 21)", async () => {
  const twentyPages = Array.from({ length: 20 }, (_, index) => [
    { Id: `u-${String(index + 1)}`, Name: `User ${String(index + 1)}` },
  ]);
  const atLimit = emby.connect(
    { baseUrl: startEmby({ usersPages: twentyPages, usersTotal: 20 }), apiKey: KEY },
    new AbortController().signal,
  );
  const accounts = await atLimit.watched?.accounts();
  expect(accounts).toHaveLength(20);

  const twentyOnePages = Array.from({ length: 21 }, (_, index) => [
    { Id: `u-${String(index + 1)}`, Name: `User ${String(index + 1)}` },
  ]);
  const overLimit = emby.connect(
    { baseUrl: startEmby({ usersPages: twentyOnePages, usersTotal: 21 }), apiKey: KEY },
    new AbortController().signal,
  );
  await expect(overLimit.watched?.accounts()).rejects.toThrow("Emby returned too many accounts to read safely.");
});

test("rejects truncated Emby pagination for both accounts and items", async () => {
  const truncatedAccounts = emby.connect(
    {
      baseUrl: startEmby({
        usersPages: [[{ Id: "u-1", Name: "Alice" }], []],
        usersTotal: 5,
      }),
      apiKey: KEY,
    },
    new AbortController().signal,
  );
  await expect(truncatedAccounts.watched?.accounts()).rejects.toThrow(
    "Emby stopped returning accounts before finishing the list.",
  );

  const truncatedItems = emby.connect(
    {
      baseUrl: startEmby({
        itemsPages: [
          [
            {
              Id: "1",
              Type: "Movie",
              Path: "/media/movies/A.mkv",
              UserData: { Played: true, PlaybackPositionTicks: 0 },
            },
          ],
          [],
        ],
        itemsTotal: 5,
      }),
      apiKey: KEY,
    },
    new AbortController().signal,
  );
  await expect(truncatedItems.watched?.itemsForAccount("u-1")).rejects.toThrow(
    "Emby stopped returning items before finishing the list.",
  );
});
