import { describe, expect, test } from "bun:test";
import { parseListRef, parseListSource, parseTraktListRef } from "../../src/core/lists/parse";
import { fetchTraktList, TraktError } from "../../src/core/lists/trakt";
import type { TraktFetch } from "../../src/core/lists/trakt";
import { MAX_LIST_ITEMS, MAX_LIST_PAGES } from "../../src/core/metadata/tmdb-lists";

const SECRET_ID = "trakt-super-secret-client-id-value";

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

describe("Trakt list and watchlist URL parsing", () => {
  test("accepts public Trakt list URLs, shorthand paths, numeric IDs, and watchlists", () => {
    expect(parseListSource("trakt_list")).toBe("trakt_list");
    expect(parseListSource("trakt_watchlist")).toBe("trakt_watchlist");
    expect(parseListSource("trakt")).toBeNull();
    expect(parseListSource("trakt_custom")).toBeNull();

    expect(parseTraktListRef("trakt_list", "https://trakt.tv/users/alice/lists/sci-fi")).toBe(
      "users/alice/lists/sci-fi",
    );
    expect(parseTraktListRef("trakt_list", "https://app.trakt.tv/users/alice/lists/sci-fi")).toBe(
      "users/alice/lists/sci-fi",
    );
    expect(parseTraktListRef("trakt_list", "https://www.trakt.tv/users/alice.m/lists/top_10?sort=rank")).toBe(
      "users/alice.m/lists/top_10",
    );
    expect(parseTraktListRef("trakt_list", "users/alice/lists/sci-fi")).toBe("users/alice/lists/sci-fi");
    expect(parseTraktListRef("trakt_list", "https://trakt.tv/lists/98765/")).toBe("lists/98765");
    expect(parseTraktListRef("trakt_list", "https://app.trakt.tv/lists/98765")).toBe("lists/98765");
    expect(parseTraktListRef("trakt_list", "lists/98765")).toBe("lists/98765");
    expect(parseTraktListRef("trakt_list", "/lists/98765/")).toBe("lists/98765");
    expect(parseTraktListRef("trakt_list", "98765")).toBe("lists/98765");

    expect(parseTraktListRef("trakt_watchlist", "https://trakt.tv/users/bob.smith/watchlist")).toBe(
      "users/bob.smith/watchlist",
    );
    expect(parseTraktListRef("trakt_watchlist", "https://app.trakt.tv/users/alice/watchlist")).toBe(
      "users/alice/watchlist",
    );
    expect(parseTraktListRef("trakt_watchlist", "https://www.trakt.tv/users/bob_2/watchlist/")).toBe(
      "users/bob_2/watchlist",
    );
    expect(parseTraktListRef("trakt_watchlist", "users/bob.smith/watchlist")).toBe("users/bob.smith/watchlist");
    expect(parseTraktListRef("trakt_watchlist", "/users/bob.smith/watchlist/")).toBe("users/bob.smith/watchlist");
    expect(parseTraktListRef("trakt_watchlist", "bob.smith")).toBe("users/bob.smith/watchlist");

    expect(parseListRef("tmdb_list", "42")).toBe("42");
    expect(parseListRef("trakt_list", "42")).toBe("lists/42");
    expect(parseListRef("trakt_watchlist", "alice")).toBe("users/alice/watchlist");
  });

  test("rejects non-https URLs, wrong hosts, credentials, traversal, whitespace, and malformed refs", () => {
    for (const bad of [
      "",
      "   ",
      "http://trakt.tv/users/alice/lists/sci-fi",
      "https://evil.example/users/alice/lists/sci-fi",
      "https://user:pass@trakt.tv/users/alice/lists/sci-fi",
      "https://trakt.tv/users/alice/lists/../other",
      "users/alice/lists/has space",
      "users/../lists/sci-fi",
      "0",
      "-12",
      "https://trakt.tv/movies/dune",
    ]) {
      expect(parseTraktListRef("trakt_list", bad)).toBeNull();
    }
    for (const bad of [
      "",
      "..",
      "alice..bob",
      "users/../watchlist",
      "users/alice/lists/sci-fi",
      "http://trakt.tv/users/alice/watchlist",
      "https://evil.example/users/alice/watchlist",
      "https://user:pass@trakt.tv/users/alice/watchlist",
      "https://trakt.tv/users/alice/lists/sci-fi",
      "has space",
    ]) {
      expect(parseTraktListRef("trakt_watchlist", bad)).toBeNull();
    }
  });
});

describe("fetchTraktList", () => {
  test("sends Trakt v2 headers, maps movies and shows, skips missing TMDB IDs, paginates, and deduplicates", async () => {
    const calls: { readonly url: string; readonly headers: Headers }[] = [];
    const page1 = Array.from({ length: 100 }, (_, index) =>
      index === 99
        ? { movie: { title: "Missing TMDB", year: 2020, ids: { trakt: 999 } } }
        : { movie: { title: index === 0 ? "" : `Movie ${String(index)}`, year: 2021, ids: { tmdb: index + 1 } } },
    );
    const page2 = [
      { movie: { title: "Dup Movie", year: 2021, ids: { tmdb: 1 } } },
      { movie: { title: "Second Page Film", year: 2024, ids: { tmdb: 200 } } },
    ];
    const fetchFn: TraktFetch = async (input, init) => {
      const url = requestUrl(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      if (url.includes("page=1")) {
        return new Response(JSON.stringify(page1), {
          headers: { "content-type": "application/json", "x-pagination-page-count": "2" },
        });
      }
      return new Response(JSON.stringify(page2), {
        headers: { "content-type": "application/json", "x-pagination-page-count": "2" },
      });
    };

    const movies = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "users/alice/lists/sci-fi",
      itemType: "movie",
      fetch: fetchFn,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://api.trakt.tv/users/alice/lists/sci-fi/items/movie?page=1&limit=100");
    expect(calls[0]?.headers.get("trakt-api-version")).toBe("2");
    expect(calls[0]?.headers.get("trakt-api-key")).toBe(SECRET_ID);
    expect(calls[0]?.headers.get("accept")).toBe("application/json");
    expect(calls[0]?.headers.get("user-agent")).toBe("Cevarr");
    expect(movies.truncated).toBe(false);
    expect(movies.name).toBe("Trakt list (users/alice/lists/sci-fi)");
    expect(movies.entries).toHaveLength(100);
    expect(movies.entries[0]).toEqual({ id: "1", type: "movie", title: "TMDB #1", year: 2021, posterPath: null });
    expect(movies.entries[99]).toEqual({
      id: "200",
      type: "movie",
      title: "Second Page Film",
      year: 2024,
      posterPath: null,
    });

    const showCalls: string[] = [];
    const shows = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_watchlist",
      externalId: "users/bob/watchlist",
      itemType: "series",
      fetch: async (input) => {
        showCalls.push(requestUrl(input));
        return Response.json([
          { show: { title: "Severance", year: 2022, ids: { tmdb: 95_396 } } },
          { show: { title: "No TMDB", year: 2020, ids: {} } },
        ]);
      },
    });
    expect(showCalls).toEqual(["https://api.trakt.tv/users/bob/watchlist/shows?page=1&limit=100"]);
    expect(shows).toEqual({
      id: "users/bob/watchlist",
      name: "Trakt watchlist (users/bob/watchlist)",
      truncated: false,
      entries: [{ id: "95396", type: "series", title: "Severance", year: 2022, posterPath: null }],
    });

    const listShowCalls: string[] = [];
    await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "lists/98765",
      itemType: "series",
      fetch: async (input) => {
        listShowCalls.push(requestUrl(input));
        return Response.json([{ show: { title: "Andor", year: 2022, ids: { tmdb: 83_867 } } }]);
      },
    });
    expect(listShowCalls).toEqual(["https://api.trakt.tv/lists/98765/items/show?page=1&limit=100"]);
  });

  test("caps pagination at MAX_LIST_PAGES and MAX_LIST_ITEMS, handles clamped pages, and flags missing-header truncation", async () => {
    let calls = 0;
    const result = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "lists/77",
      itemType: "movie",
      fetch: async () => {
        calls += 1;
        const batch = Array.from({ length: 100 }, (_, index) => ({
          movie: { title: `M ${String(calls)}-${String(index)}`, year: 2020, ids: { tmdb: calls * 1000 + index + 1 } },
        }));
        return new Response(JSON.stringify(batch), {
          headers: { "content-type": "application/json", "x-pagination-page-count": "50" },
        });
      },
    });
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(MAX_LIST_ITEMS);
    expect(calls).toBeLessThanOrEqual(MAX_LIST_PAGES);

    // Server-clamped page limit (50 items < 100 requested, X-Pagination-Page-Count: 3) must read all 3 pages.
    let clampedCalls = 0;
    const clamped = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "lists/88",
      itemType: "movie",
      fetch: async () => {
        clampedCalls += 1;
        const batch = Array.from({ length: 50 }, (_, index) => ({
          movie: {
            title: `C ${String(clampedCalls)}-${String(index)}`,
            year: 2022,
            ids: { tmdb: clampedCalls * 100 + index + 1 },
          },
        }));
        return new Response(JSON.stringify(batch), {
          headers: { "content-type": "application/json", "x-pagination-page-count": "3" },
        });
      },
    });
    expect(clampedCalls).toBe(3);
    expect(clamped.entries).toHaveLength(150);
    expect(clamped.truncated).toBe(false);

    // Missing X-Pagination-Page-Count hitting MAX_LIST_PAGES full pages with < MAX_LIST_ITEMS TMDB entries sets truncated=true.
    let noHeaderCalls = 0;
    const noHeader = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "lists/89",
      itemType: "movie",
      fetch: async () => {
        noHeaderCalls += 1;
        const batch = Array.from({ length: 100 }, (_, index) =>
          index === 0
            ? { movie: { title: `N ${String(noHeaderCalls)}`, year: 2022, ids: { tmdb: noHeaderCalls } } }
            : { movie: { title: "No TMDB", year: 2022, ids: { trakt: index + 1 } } },
        );
        return Response.json(batch);
      },
    });
    expect(noHeaderCalls).toBe(MAX_LIST_PAGES);
    expect(noHeader.entries).toHaveLength(MAX_LIST_PAGES);
    expect(noHeader.truncated).toBe(true);
  });

  test("retries 429 using Retry-After (backing off when blank), validates externalId, and separates 401 vs 403", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const retried = await fetchTraktList({
      clientId: SECRET_ID,
      source: "trakt_list",
      externalId: "lists/12",
      itemType: "movie",
      sleep: async (ms) => {
        waits.push(ms);
      },
      fetch: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("slow down", { status: 429, headers: { "retry-after": "3" } });
        }
        if (attempts === 2) {
          return new Response("blank header", { status: 429, headers: { "retry-after": "   " } });
        }
        return Response.json([{ movie: { title: "Recovered", year: 2023, ids: { tmdb: 55 } } }]);
      },
    });
    expect(waits).toEqual([3000, 4000]);
    expect(retried.entries.map((entry) => entry.id)).toEqual(["55"]);

    // Tampered externalId is rejected before any network call.
    let badRefCalls = 0;
    await expect(
      fetchTraktList({
        clientId: SECRET_ID,
        source: "trakt_list",
        externalId: "users/me/settings?x=1#",
        itemType: "movie",
        fetch: async () => {
          badRefCalls += 1;
          return Response.json([]);
        },
      }),
    ).rejects.toMatchObject({ status: 400, isInvalidKey: false });
    expect(badRefCalls).toBe(0);

    await expect(
      fetchTraktList({
        clientId: "   ",
        source: "trakt_list",
        externalId: "lists/1",
        itemType: "movie",
        fetch: async () => {
          throw new Error("should not call");
        },
      }),
    ).rejects.toMatchObject({ status: 403, isInvalidKey: true });

    const errorCases: readonly { readonly name: string; readonly fetch: TraktFetch; readonly status: number }[] = [
      {
        name: "401",
        status: 401,
        fetch: async () => new Response(`bad ${SECRET_ID}`, { status: 401 }),
      },
      {
        name: "403",
        status: 403,
        fetch: async () => new Response(`denied ${SECRET_ID}`, { status: 403 }),
      },
      {
        name: "404",
        status: 404,
        fetch: async () => new Response("missing", { status: 404 }),
      },
      {
        name: "429-exhausted",
        status: 429,
        fetch: async () => new Response(`rate ${SECRET_ID}`, { status: 429, headers: { "retry-after": "1" } }),
      },
      {
        name: "bad-json-shape",
        status: 502,
        fetch: async () => Response.json({ not: "an array" }),
      },
      {
        name: "network-error",
        status: 502,
        fetch: async () => {
          throw new Error(`network boom ${SECRET_ID}`);
        },
      },
    ];
    for (const item of errorCases) {
      let caught: unknown = null;
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- check each failure mode cleanly
        await fetchTraktList({
          clientId: SECRET_ID,
          source: "trakt_list",
          externalId: "lists/1",
          itemType: "movie",
          sleep: async () => {
            await Promise.resolve();
          },
          fetch: item.fetch,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TraktError);
      const traktError = caught as TraktError;
      expect(traktError.status).toBe(item.status);
      expect(traktError.message).not.toContain(SECRET_ID);
      expect(traktError.isInvalidKey).toBe(item.name === "403");
    }
  });
});
