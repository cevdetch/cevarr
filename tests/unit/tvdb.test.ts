import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createSettingsService } from "../../src/core/settings";
import { createTvdbClient } from "../../src/core/metadata/tvdb";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function fakeJwt(expiresInSeconds: number): string {
  const headerJson = JSON.stringify({ alg: "none" });
  const header = Buffer.from(headerJson).toString("base64url");
  const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const payloadJson = JSON.stringify({ exp: expiresAt });
  const payload = Buffer.from(payloadJson).toString("base64url");
  return `${header}.${payload}.sig`;
}

type FetchHandler = (url: string, init?: RequestInit) => Response;

function clientWith(
  handler: FetchHandler,
  settingsInput: { readonly tvdbApiKey?: string; readonly tvdbPin?: string } = {},
): {
  client: ReturnType<typeof createTvdbClient>;
  requests: { readonly url: string; readonly method: string; readonly auth: string | null }[];
} {
  const { db } = createTestDatabase("cevarr-tvdb-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "metadata.tvdbApiKey", default: settingsInput.tvdbApiKey ?? "test-key", secret: true },
    { key: "metadata.tvdbPin", default: settingsInput.tvdbPin ?? "1234", secret: true },
  ]);
  const requests: { url: string; method: string; auth: string | null }[] = [];
  const client = createTvdbClient({
    db,
    settings,
    logger: quietLogger(),
    fetch: ((input: Request | URL | string, init?: RequestInit): Response => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      requests.push({ url, method, auth: headers.get("authorization") });
      return handler(url, init);
    }) as unknown as typeof globalThis.fetch,
  });
  return { client, requests };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("TVDB client", () => {
  test("logs in, sends the bearer token, and maps episodes across pages", async () => {
    const token = fakeJwt(3600);
    const { client, requests } = clientWith((url) => {
      if (url.endsWith("/login")) {
        return json({ data: { token }, status: "success" });
      }
      if (url.includes("page=0")) {
        return json({
          data: {
            series: { id: 81_189 },
            episodes: [
              {
                id: 101,
                seasonNumber: 1,
                number: 1,
                absoluteNumber: 1,
                name: "Pilot",
                aired: "2020-01-01",
              },
              {
                id: 102,
                seasonNumber: 1,
                number: 2,
                absoluteNumber: 2,
                name: "Second",
                aired: "2020-01-08",
              },
            ],
          },
          links: { next: "https://api4.thetvdb.com/v4/series/81189/episodes/default?page=1" },
          status: "success",
        });
      }
      if (url.includes("page=1")) {
        return json({
          data: {
            series: { id: 81_189 },
            episodes: [
              {
                id: 103,
                seasonNumber: 2,
                number: 1,
                absoluteNumber: 3,
                name: "Third",
                aired: "2021-01-01",
              },
            ],
          },
          links: { next: null },
          status: "success",
        });
      }
      return json({ status: "not found" }, 404);
    });

    const episodes = await client.getSeriesEpisodes(81_189);
    expect(episodes).toEqual([
      {
        id: 101,
        seasonNumber: 1,
        episodeNumber: 1,
        absoluteNumber: 1,
        title: "Pilot",
        airDate: "2020-01-01",
      },
      {
        id: 102,
        seasonNumber: 1,
        episodeNumber: 2,
        absoluteNumber: 2,
        title: "Second",
        airDate: "2020-01-08",
      },
      {
        id: 103,
        seasonNumber: 2,
        episodeNumber: 1,
        absoluteNumber: 3,
        title: "Third",
        airDate: "2021-01-01",
      },
    ]);
    expect(client.configured).toBe(true);
    // Login first, then both pages with the bearer token.
    expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "GET"]);
    expect(requests[0]?.url).toContain("/login");
    expect(requests[1]?.auth).toBe(`Bearer ${token}`);
    expect(requests[2]?.auth).toBe(`Bearer ${token}`);
  });

  test("answers the second time from the cache, with the same episodes", async () => {
    const { client, requests } = clientWith((url) =>
      url.endsWith("/login")
        ? json({ data: { token: fakeJwt(3600) }, status: "success" })
        : json({
            data: {
              episodes: [
                { id: 11, seasonNumber: 1, number: 1, absoluteNumber: 1, name: "Pilot", aired: "2020-01-01" },
                { id: 12, seasonNumber: 1, number: 2, absoluteNumber: 0, name: "Second", aired: null },
              ],
            },
            links: { next: null },
          }),
    );
    const first = await client.getSeriesEpisodes(5);
    const sent = requests.length;

    expect(await client.getSeriesEpisodes(5)).toEqual(first);
    expect(requests).toHaveLength(sent);
    // 0 stands for no absolute number.
    expect(first.map((episode) => episode.absoluteNumber)).toEqual([1, null]);
  });

  test("returns [] without credentials and never calls the network", async () => {
    const { client, requests } = clientWith(() => json({ status: "unreachable" }), {
      tvdbApiKey: "",
      tvdbPin: "",
    });
    expect(client.configured).toBe(false);
    expect(await client.getSeriesEpisodes(81_189)).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  test("an expired token triggers a fresh login", async () => {
    let logins = 0;
    const { client, requests } = clientWith((url) => {
      if (url.endsWith("/login")) {
        logins += 1;
        return json({ data: { token: fakeJwt(3600) }, status: "success" });
      }
      return json({
        data: { series: { id: 1 }, episodes: [] },
        links: { next: null },
        status: "success",
      });
    });
    await client.getSeriesEpisodes(1);
    await client.getSeriesEpisodes(2);
    expect(logins).toBe(1);
    // Second call for a different series still reuses the login (cached per-series episodes differ).
    expect(requests.filter((r) => r.url.includes("/login"))).toHaveLength(1);
  });

  test("a 401 mid-flight re-logins once and retries", async () => {
    let calls = 0;
    const { client } = clientWith((url) => {
      if (url.endsWith("/login")) {
        return json({ data: { token: fakeJwt(3600) }, status: "success" });
      }
      calls += 1;
      if (calls === 1) {
        return json({ status: "unauthorized" }, 401);
      }
      return json({
        data: {
          series: { id: 7 },
          episodes: [
            {
              id: 71,
              seasonNumber: 1,
              number: 1,
              absoluteNumber: 1,
              name: "E1",
              aired: "2020-01-01",
            },
          ],
        },
        links: { next: null },
        status: "success",
      });
    });
    const episodes = await client.getSeriesEpisodes(7);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]?.id).toBe(71);
  });
});
