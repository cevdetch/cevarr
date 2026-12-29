import { afterEach, expect, test } from "bun:test";
import { navidrome } from "../../src/core/media-servers/navidrome";
import type { MediaServerClient } from "../../src/core/media-servers/types";

const KEY = "test-key";
const servers: Bun.Server<undefined>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.stop(true)));
});

interface FakeNavidrome {
  readonly client: (apiKey?: string) => MediaServerClient;
  /** The endpoints asked, in order. */
  readonly asked: string[];
  /** Addresses that carried anything beside the path. */
  readonly queries: string[];
}

function failed(code: number, message: string): Readonly<Record<string, unknown>> {
  return { status: "failed", error: { code, message } };
}

/** Answers as Navidrome 0.66.0 does; `busyFor` is how many looks find a scan running. */
function startNavidrome(options: { admin?: boolean; busyFor?: number } = {}): FakeNavidrome {
  const { admin = true } = options;
  let busyFor = options.busyFor ?? 0;
  const asked: string[] = [];
  const queries: string[] = [];

  function answer(endpoint: string, form: URLSearchParams): Readonly<Record<string, unknown>> {
    if (form.get("apiKey") !== KEY) {
      return failed(44, "Invalid API key");
    }
    switch (endpoint) {
      case "tokenInfo": {
        return { tokenInfo: { username: "sam" } };
      }
      case "getUser": {
        return { user: { username: form.get("username"), adminRole: admin } };
      }
      case "getMusicFolders": {
        return {
          musicFolders: {
            musicFolder: [
              { id: 1, name: "Music Library" },
              { id: 2, name: "Live" },
            ],
          },
        };
      }
      case "getScanStatus": {
        busyFor -= 1;
        return { scanStatus: { scanning: busyFor >= 0 } };
      }
      case "startScan": {
        return admin
          ? { scanStatus: { scanning: true } }
          : failed(50, "User is not authorized for the given operation");
      }
      default: {
        return {};
      }
    }
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      const { pathname, search } = new URL(request.url);
      const endpoint = pathname.replace("/rest/", "");
      asked.push(endpoint);
      if (search !== "") {
        queries.push(search);
      }
      const form = new URLSearchParams(await request.text());
      return Response.json({
        "subsonic-response": {
          status: "ok",
          type: "navidrome",
          serverVersion: "0.66.0 (759695ae)",
          ...answer(endpoint, form),
        },
      });
    },
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${String(server.port)}`;
  return {
    client: (apiKey = KEY) => navidrome.connect({ baseUrl, apiKey }, new AbortController().signal),
    asked,
    queries,
  };
}

test("tells its version, its libraries and that an admin's key may scan", async () => {
  const { client, queries } = startNavidrome();

  await expect(client().version?.()).resolves.toBe("0.66.0");
  await expect(client().mayScan?.()).resolves.toBeTrue();
  await expect(client().libraries()).resolves.toEqual([
    { id: "1", name: "Music Library", folders: [] },
    { id: "2", name: "Live", folders: [] },
  ]);
  // The key travels in the body, where no access log keeps it.
  expect(queries).toEqual([]);
});

test("asks for one scan for all its libraries", async () => {
  const { client, asked } = startNavidrome();
  const round = client();

  await expect(round.scan("1", [])).resolves.toBeTrue();
  await expect(round.scan("2", [])).resolves.toBeTrue();
  await client().scan("1", []);

  expect(asked).toEqual(["getScanStatus", "startScan", "getScanStatus", "startScan"]);
});

test("waits for a scan that is running, as Navidrome would drop the request", async () => {
  const { client, asked } = startNavidrome({ busyFor: 1 });

  await expect(client().scan("1", [])).resolves.toBeTrue();

  expect(asked).toEqual(["getScanStatus", "getScanStatus", "startScan"]);
});

test("a key of someone who is no admin may not scan", async () => {
  const { client } = startNavidrome({ admin: false });

  await expect(client().mayScan?.()).resolves.toBeFalse();
  await expect(client().scan("1", [])).resolves.toBeFalse();
});

test("names Navidrome when it refuses the key", async () => {
  const { client } = startNavidrome();

  await expect(client("wrong").libraries()).rejects.toThrow(
    "Navidrome did not accept the API key.",
  );
});

test("does not take another Subsonic server for Navidrome", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ "subsonic-response": { status: "ok", type: "gonic" } }),
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${String(server.port)}`;
  const client = navidrome.connect({ baseUrl, apiKey: KEY }, new AbortController().signal);

  await expect(client.version?.()).rejects.toThrow("not Navidrome's");
});
