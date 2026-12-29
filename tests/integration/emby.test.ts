import { afterEach, expect, test } from "bun:test";
import { emby } from "../../src/core/media-servers/emby";

const KEY = "test-key";
const servers: Bun.Server<undefined>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.stop(true)));
});

/** Answers as Emby 4.10.3 does. */
function startEmby(refreshed: string[]): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      if (request.headers.get("x-emby-token") !== KEY) {
        return new Response("Access token is invalid or expired.", { status: 401 });
      }
      const { pathname } = new URL(request.url);
      if (pathname === "/Library/VirtualFolders") {
        return Response.json([{ Name: "Movies", ItemId: "3", Locations: ["/media/movies"] }]);
      }
      refreshed.push(`${request.method} ${pathname}`);
      return new Response(null, { status: 204 });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${String(server.port)}`;
}

test("lists Emby's libraries and has one scanned", async () => {
  const refreshed: string[] = [];
  const connection = { baseUrl: startEmby(refreshed), apiKey: KEY };
  const client = emby.connect(connection, new AbortController().signal);

  await expect(client.libraries()).resolves.toEqual([
    { id: "3", name: "Movies", folders: ["/media/movies"] },
  ]);
  await expect(client.scan("3", [])).resolves.toBeTrue();

  expect(refreshed).toEqual(["POST /Items/3/Refresh"]);
});

test("names Emby when it refuses the key", async () => {
  const connection = { baseUrl: startEmby([]), apiKey: "wrong" };
  const client = emby.connect(connection, new AbortController().signal);

  await expect(client.libraries()).rejects.toThrow("Emby did not accept the API key.");
});
