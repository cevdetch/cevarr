import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createLogger } from "../../../src/core/logging";
import { createOpenSubtitlesClient } from "../../../src/modules/subtitles/opensubtitles";
import { SubtitleProviderError } from "../../../src/modules/subtitles/opensubtitles-types";
import type {
  OpenSubtitlesClient,
  OpenSubtitlesClientOptions,
  SubtitleSearchRequest,
} from "../../../src/modules/subtitles/opensubtitles-types";

interface Call {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
}

type Handler = (call: Call) => Response | null;

const calls: Call[] = [];
let origin = "";
const unhandled: Handler = () => null;
let handler = unhandled;

function respond(next: Handler): void {
  handler = next;
}

const START = Date.parse("2026-01-01T00:00:00Z");
let clock = START;
let logs: string[] = [];
let credentials = { username: "admin-name", password: "pass-1", apiKey: "key-1" };
let logins = 0;

function jwt(expiresAt: number): string {
  return `x.${btoa(JSON.stringify({ exp: expiresAt / 1000 }))}.y`;
}

function subtitle(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attributes: {
      language: "pt-BR",
      download_count: "12",
      hearing_impaired: true,
      foreign_parts_only: false,
      ai_translated: false,
      machine_translated: true,
      moviehash_match: true,
      release: "Some.Release.1080p",
      url: "https://www.opensubtitles.com/x",
      feature_details: { season_number: 2, episode_number: "3" },
      files: [{ file_id: 77 }],
      ...over,
    },
  };
}

function standard(call: Call): Response {
  switch (call.url.pathname) {
    case "/login": {
      logins++;
      return Response.json({ token: jwt(START + 86_400_000 + logins * 1000) });
    }
    case "/subtitles": {
      return Response.json({ total_pages: 1, data: [subtitle()] });
    }
    case "/download": {
      return Response.json({
        link: `${origin}/file`,
        remaining: 9,
        reset_time_utc: "2026-01-02T00:00:00Z",
      });
    }
    default: {
      return new Response("1\n00:00:01,000 --> 00:00:02,000\nHi\n");
    }
  }
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request): Promise<Response> {
    const text = await request.text();
    const call = {
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: text === "" ? null : (JSON.parse(text) as unknown),
    };
    calls.push(call);
    return handler(call) ?? standard(call);
  },
});
origin = `http://127.0.0.1:${server.port}`;
afterAll(async () => {
  await server.stop(true);
});

function makeClient(over: Partial<OpenSubtitlesClientOptions> = {}): OpenSubtitlesClient {
  return createOpenSubtitlesClient({
    credentials: () => credentials,
    version: "1.2.3",
    logger: createLogger({
      level: "debug",
      sink: (line) => {
        logs.push(line);
      },
    }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    baseUrl: origin,
    allowLoopbackDownloads: true,
    ...over,
  });
}

const movie: SubtitleSearchRequest = {
  tmdbId: "0603",
  episode: null,
  languages: ["pt-BR", "en"],
  moviehash: "00AB",
};

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SubtitleProviderError) {
      return error.kind;
    }
    throw error;
  }
  return "no error";
}

function paths(): string[] {
  return calls.map((call) => call.url.pathname);
}

beforeEach(() => {
  calls.length = 0;
  handler = unhandled;
  clock = START;
  logs = [];
  logins = 0;
  credentials = { username: "admin-name", password: "pass-1", apiKey: "key-1" };
});

function answers(pathname: string, status: number): Handler {
  return (call) => (call.url.pathname === pathname ? new Response(null, { status }) : null);
}

describe("download failures", () => {
  test("only a link that is gone says the subtitle is bad", async () => {
    const kinds: string[] = [];
    for (const status of [403, 404, 408, 410]) {
      respond(answers("/file", status));
      // eslint-disable-next-line eslint/no-await-in-loop -- one handler at a time
      kinds.push(await failure(makeClient().download("77")));
    }
    expect(kinds).toEqual(["linkHost", "refused", "linkHost", "refused"]);
  });

  test("a subtitle the provider does not have is refused", async () => {
    respond(answers("/download", 404));
    expect(await failure(makeClient().download("77"))).toBe("refused");
  });
});

describe("search", () => {
  test("sends the canonical query without a login token", async () => {
    const found = await makeClient().search(movie);
    expect(calls[0]?.url.search).toBe(
      "?ai_translated=exclude&languages=en,pt-br&moviehash=00ab&order_by=download_count&order_direction=desc&tmdb_id=603",
    );
    expect(calls[0]?.headers.get("api-key")).toBe("key-1");
    expect(calls[0]?.headers.get("user-agent")).toBe("Cevarr v1.2.3");
    expect(calls[0]?.headers.get("accept")).toBe("application/json");
    expect(calls[0]?.headers.get("authorization")).toBeNull();
    expect(found).toEqual([
      {
        provider: "opensubtitles",
        fileId: "77",
        language: "pt-br",
        forced: false,
        hearingImpaired: true,
        aiTranslated: false,
        machineTranslated: true,
        fileCount: 1,
        season: 2,
        episode: 3,
        releaseName: "Some.Release.1080p",
        hashMatch: true,
        downloadCount: 12,
        url: "https://www.opensubtitles.com/x",
      },
    ]);
  });

  test("asks for episodes by the series id and reads at most two pages", async () => {
    respond(() =>
      Response.json({ total_pages: 9, data: [subtitle(), subtitle({ files: [] }), 1] }),
    );
    const found = await makeClient().search({
      tmdbId: 1399,
      episode: { season: 0, episode: 4 },
      languages: ["en"],
      moviehash: null,
    });
    expect(calls.map((call) => call.url.search)).toEqual([
      "?ai_translated=exclude&episode_number=4&languages=en&order_by=download_count&order_direction=desc&parent_tmdb_id=1399&season_number=0",
      "?ai_translated=exclude&episode_number=4&languages=en&order_by=download_count&order_direction=desc&page=2&parent_tmdb_id=1399&season_number=0",
    ]);
    expect(found).toHaveLength(2);
  });

  test("spaces requests to four per second", async () => {
    const client = makeClient();
    await client.search(movie);
    await client.search(movie);
    await client.search(movie);
    expect(clock - START).toBe(500);
  });

  test("rejects an answer of the wrong shape", async () => {
    respond(() => Response.json({ data: "none" }));
    expect(await failure(makeClient().search(movie))).toBe("badResponse");
    respond(() => new Response("<html></html>"));
    expect(await failure(makeClient().search(movie))).toBe("badResponse");
  });

  test("never follows a redirect to another host with the key", async () => {
    respond(
      () =>
        new Response(null, {
          status: 301,
          headers: { location: `http://localhost:${server.port}/elsewhere` },
        }),
    );
    expect(await failure(makeClient().search(movie))).toBe("badResponse");
    expect(paths()).toEqual(["/subtitles"]);
  });

  test("follows a redirect on the same host", async () => {
    respond((call) =>
      call.url.pathname === "/subtitles"
        ? new Response(null, { status: 301, headers: { location: "/canonical" } })
        : Response.json({ data: [] }),
    );
    expect(await makeClient().search(movie)).toEqual([]);
    expect(paths()).toEqual(["/subtitles", "/canonical"]);
  });
});

describe("account", () => {
  test("makes no request while the account is incomplete", async () => {
    credentials = { ...credentials, password: "" };
    const client = makeClient();
    expect(client.state().status).toBe("notConfigured");
    expect(await failure(client.search(movie))).toBe("notConfigured");
    expect(await failure(client.download("77"))).toBe("notConfigured");
    expect(await failure(client.testLogin())).toBe("notConfigured");
    expect(calls).toHaveLength(0);
  });

  test("reuses the login until shortly before the token expires", async () => {
    const client = makeClient();
    const result = await client.download("77");
    await client.download("77");
    expect(logins).toBe(1);
    expect(result.remaining).toBe(9);
    expect(result.resetAt).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(new TextDecoder().decode(result.bytes)).toContain("-->");
    expect(client.state()).toEqual({ status: "ready", remaining: 9 });
    const [, link, file] = calls;
    expect(link?.body).toEqual({ file_id: 77, sub_format: "srt" });
    expect(link?.headers.get("authorization")).toStartWith("Bearer ");
    expect(file?.headers.get("authorization")).toBeNull();
    expect(file?.headers.get("api-key")).toBeNull();

    clock = START + 86_400_000 - 4 * 60 * 1000;
    await client.download("77");
    expect(logins).toBe(2);
  });

  test("logs in again after a change of settings", async () => {
    const client = makeClient();
    await client.download("77");
    credentials = { ...credentials, password: "pass-2" };
    expect(client.state()).toEqual({ status: "ready", remaining: null });
    await client.download("77");
    expect(logins).toBe(2);
  });

  test("repeats a download once after a 401", async () => {
    let refused = false;
    respond((call) => {
      if (call.url.pathname !== "/download" || refused) {
        return null;
      }
      refused = true;
      return new Response(null, { status: 401 });
    });
    await makeClient().download("77");
    expect(paths()).toEqual(["/login", "/download", "/login", "/download", "/file"]);
  });

  test("parks on a second 401 until the settings change", async () => {
    respond((call) =>
      call.url.pathname === "/download" ? new Response(null, { status: 401 }) : null,
    );
    const client = makeClient();
    expect(await failure(client.download("77"))).toBe("credentials");
    expect(logins).toBe(2);
    clock += 30 * 86_400_000;
    expect(client.state()).toMatchObject({ status: "parked", kind: "credentials", until: null });
    const before = calls.length;
    expect(await failure(client.search(movie))).toBe("credentials");
    expect(calls).toHaveLength(before);

    handler = unhandled;
    credentials = { ...credentials, apiKey: "key-2" };
    expect(client.state().status).toBe("ready");
    await client.download("77");
  });

  test("parks a refused key and a refused login", async () => {
    respond(() => new Response(null, { status: 403 }));
    const client = makeClient();
    expect(await failure(client.testLogin())).toBe("credentials");
    expect(await failure(client.search(movie))).toBe("credentials");
    expect(calls).toHaveLength(1);
  });

  test("a login test tries again although the credentials were refused", async () => {
    respond(() => new Response(null, { status: 401 }));
    const client = makeClient();
    expect(await failure(client.testLogin())).toBe("credentials");
    expect(await failure(client.testLogin())).toBe("credentials");
    expect(calls).toHaveLength(2);
    expect(client.state()).toMatchObject({ status: "parked", kind: "credentials" });

    handler = unhandled;
    await client.testLogin();
    expect(client.state().status).toBe("ready");
    expect(await client.search(movie)).toHaveLength(1);
  });

  test("a login test still waits out a rate limit", async () => {
    respond(() => new Response(null, { status: 429 }));
    const client = makeClient();
    expect(await failure(client.search(movie))).toBe("rateLimited");
    expect(await failure(client.testLogin())).toBe("rateLimited");
    expect(calls).toHaveLength(1);
  });

  test("uses an assigned host only within the provider's domain", async () => {
    const hosts: string[] = [];
    let assigned = "";
    const fake = (async (input: URL): Promise<Response> => {
      hosts.push(input.host);
      if (input.pathname.endsWith("/login")) {
        return Response.json({ token: "t", base_url: assigned });
      }
      return input.pathname.endsWith("/download")
        ? Response.json({ link: "https://files.example.test/a" })
        : new Response("data");
    }) as unknown as typeof globalThis.fetch;

    for (const [value, expected] of [
      ["vip-api.opensubtitles.com", "vip-api.opensubtitles.com"],
      ["opensubtitles.com.example.test", "api.example.test"],
      ["https://example.test/?opensubtitles.com", "api.example.test"],
    ] as const) {
      assigned = value;
      hosts.length = 0;
      const client = makeClient({
        fetch: fake,
        baseUrl: "https://api.example.test/api/v1",
        resolveHost: async () => ["93.184.216.34"],
      });
      // eslint-disable-next-line eslint/no-await-in-loop -- the cases share the recorded hosts
      await client.download("77");
      expect(hosts[1]).toBe(expected);
    }
  });
});

describe("parking", () => {
  test("a used-up quota holds back downloads until the reset", async () => {
    respond((call) =>
      call.url.pathname === "/download"
        ? Response.json({ reset_time_utc: "2026-01-01T03:00:00Z" }, { status: 406 })
        : null,
    );
    const client = makeClient();
    expect(await failure(client.download("77"))).toBe("quota");
    expect(client.state()).toMatchObject({
      kind: "quota",
      until: Date.parse("2026-01-01T03:00:00Z"),
      remaining: 0,
    });
    expect(await client.search(movie)).toHaveLength(1);
    const before = calls.length;
    expect(await failure(client.download("77"))).toBe("quota");
    expect(calls).toHaveLength(before);
    clock = Date.parse("2026-01-01T03:00:00Z");
    expect(client.state().status).toBe("ready");
  });

  test.each([
    { field: "username", status: "ready" },
    { field: "password", status: "parked" },
    { field: "apiKey", status: "parked" },
  ] as const)("after a changed $field the quota leaves it $status", async ({ field, status }) => {
    respond((call) =>
      call.url.pathname === "/download" ? new Response(null, { status: 406 }) : null,
    );
    const client = makeClient();
    expect(await failure(client.download("77"))).toBe("quota");
    credentials = { ...credentials, [field]: "changed-value" };
    expect(client.state().status).toBe(status);
  });

  test("a quota answer without a reset time parks for six hours", async () => {
    respond((call) =>
      call.url.pathname === "/download" ? new Response(null, { status: 406 }) : null,
    );
    const client = makeClient();
    expect(await failure(client.download("77"))).toBe("quota");
    const state = client.state();
    expect(state.status === "parked" ? (state.until ?? 0) - clock : 0).toBe(6 * 3_600_000);
  });

  test.each([
    { status: 429, headers: { "retry-after": "30" }, kind: "rateLimited", duration: 30_000 },
    { status: 429, headers: {}, kind: "rateLimited", duration: 60_000 },
    { status: 503, headers: {}, kind: "unavailable", duration: 600_000 },
  ])("status $status parks everything", async ({ status, headers, kind, duration }) => {
    respond(() => new Response(null, { status, headers }));
    const client = makeClient();
    expect(await failure(client.search(movie))).toBe(kind);
    expect(client.state()).toMatchObject({ status: "parked", kind, until: clock + duration });
    expect(await failure(client.download("77"))).toBe(kind);
    expect(calls).toHaveLength(1);
    handler = unhandled;
    clock += duration;
    expect(await client.search(movie)).toHaveLength(1);
  });

  test("a network error parks for ten minutes", async () => {
    const client = makeClient({ baseUrl: "http://127.0.0.1:1" });
    expect(await failure(client.search(movie))).toBe("unavailable");
    expect(client.state()).toMatchObject({ kind: "unavailable", until: clock + 600_000 });
  });
});

describe("answers", () => {
  test("are read up to 5 MiB", async () => {
    respond(() => Response.json({ data: [], padding: "x".repeat(5 * 1024 * 1024) }));
    expect(await failure(makeClient().search(movie))).toBe("badResponse");
  });
});

function linkTo(link: string): void {
  respond((call) => (call.url.pathname === "/download" ? Response.json({ link }) : null));
}

describe("download link", () => {
  test.each([
    "http://example.test/a",
    "https://10.0.0.1/a",
    "https://[fd00::1]/a",
    "https://[::ffff:192.168.0.1]/a",
    "file:///etc/hostname",
    "https://user:word@93.184.216.34/a",
  ])("refuses %s", async (link) => {
    linkTo(link);
    const client = makeClient({ resolveHost: async () => ["93.184.216.34"] });
    expect(await failure(client.download("77"))).toBe("linkHost");
    expect(paths()).toEqual(["/login", "/download"]);
  });

  test("refuses loopback without the option and names that resolve inward", async () => {
    const strict = makeClient({ allowLoopbackDownloads: false });
    expect(await failure(strict.download("77"))).toBe("linkHost");
    linkTo("https://files.example.test/a");
    const inward = makeClient({ resolveHost: async () => ["93.184.216.34", "192.168.1.2"] });
    expect(await failure(inward.download("77"))).toBe("linkHost");
    expect(paths()).not.toContain("/file");
  });

  test("checks the target of a redirect", async () => {
    respond((call) =>
      call.url.pathname === "/file"
        ? new Response(null, { status: 302, headers: { location: "https://169.254.0.1/a" } })
        : null,
    );
    expect(await failure(makeClient().download("77"))).toBe("linkHost");
  });

  test("stops reading past the size limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    respond((call) => {
      if (call.url.pathname !== "/file") {
        return null;
      }
      let sent = 0;
      // A stream, so that no content length announces the size.
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller): void {
            controller.enqueue(chunk);
            sent++;
            if (sent === 6) {
              controller.close();
            }
          },
        }),
      );
    });
    expect(await failure(makeClient().download("77"))).toBe("refused");
  });

  test("keeps secrets and the link out of the logs", async () => {
    const client = makeClient();
    respond((call) =>
      call.url.pathname === "/download"
        ? Response.json({ link: "http://127.0.0.1:1/private-link" })
        : null,
    );
    expect(await failure(client.download("77"))).toBe("linkHost");
    clock += 600_000;
    respond(() => new Response(null, { status: 403 }));
    expect(await failure(client.search(movie))).toBe("credentials");
    const text = logs.join("\n");
    expect(logs.length).toBeGreaterThan(1);
    for (const secret of ["key-1", "pass-1", "admin-name", "private-link", "Bearer"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(jwt(START + 86_401_000));
  });

  test("an unusable link host holds back downloads for six hours", async () => {
    const client = makeClient();
    linkTo("https://10.0.0.1/a");
    expect(await failure(client.download("77"))).toBe("linkHost");
    const sent = calls.length;
    clock += 6 * 3_600_000 - 1;
    expect(await failure(client.download("77"))).toBe("linkHost");
    expect(calls).toHaveLength(sent);
    await client.search(movie);
    expect(calls.length).toBeGreaterThan(sent);
    clock += 1;
    expect(await failure(client.download("77"))).toBe("linkHost");
    expect(paths().filter((item) => item === "/download")).toHaveLength(2);
  });

  test("a link answered with a client error refuses the file", async () => {
    respond((call) => (call.url.pathname === "/file" ? new Response(null, { status: 410 }) : null));
    expect(await failure(makeClient().download("77"))).toBe("refused");
  });
});
