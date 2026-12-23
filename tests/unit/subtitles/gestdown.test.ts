import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createLogger } from "../../../src/core/logging";
import { createGestdownClient } from "../../../src/modules/subtitles/gestdown";
import type {
  SubtitleProvider,
  SubtitleSearchRequest,
} from "../../../src/modules/subtitles/provider";
import { languageMeets } from "../../../src/modules/subtitles/languages";
import { matchLevel } from "../../../src/modules/subtitles/release-match";
import { discardLogLine } from "../../fixtures/logs";

const TVDB_ID = 81_189;
const SHOW = "1WLU6zJky4nlJQa5oojv5R";
const START = Date.parse("2026-01-01T00:00:00Z");

type Handler = (url: URL) => Response | null;

const calls: { readonly path: string; readonly headers: Headers }[] = [];
const unhandled: Handler = () => null;
let handler = unhandled;
let clock = START;

function record(version: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subtitleId: "2b6c1b1e-0000-4000-8000-000000000001",
    version,
    completed: true,
    hearingImpaired: false,
    downloadUri: "/elsewhere",
    language: "English",
    downloadCount: 7,
    ...over,
  };
}

function standard(url: URL): Response {
  if (url.pathname.startsWith("/shows/external/tvdb/")) {
    return Response.json({
      shows: [
        { id: SHOW, name: "Breaking Bad", tvDbId: TVDB_ID },
        { id: "another-show", name: "Another", tvDbId: 1 },
      ],
    });
  }
  if (url.pathname.startsWith("/subtitles/get/")) {
    return Response.json({
      matchingSubtitles: [
        record("BlueRayREWARD,Bluray-CtrlHD", { hearingImpaired: true }),
        record("DVDRip ORPHEUS", { subtitleId: "second" }),
        record("0TV", { subtitleId: "unfinished", completed: false }),
        record("0TV", { subtitleId: "../escape" }),
      ],
    });
  }
  return new Response("1\n00:00:01,000 --> 00:00:02,000\nHi\n");
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request): Response {
    const url = new URL(request.url);
    calls.push({ path: decodeURIComponent(url.pathname), headers: request.headers });
    return handler(url) ?? standard(url);
  },
});

afterAll(async () => {
  await server.stop(true);
});

beforeEach(() => {
  calls.length = 0;
  handler = unhandled;
  clock = START;
});

function client(): SubtitleProvider {
  return createGestdownClient({
    enabled: () => true,
    version: "1.2.3",
    logger: createLogger({ level: "error", sink: discardLogLine }),
    now: () => clock,
    sleep: async () => {
      // No pauses against a local server.
    },
    baseUrl: server.url.origin,
    allowLoopbackDownloads: true,
  });
}

const EPISODE: SubtitleSearchRequest = {
  tmdbId: "1396",
  tvdbId: TVDB_ID,
  episode: { season: 1, episode: 2 },
  languages: ["en"],
  moviehash: null,
};

function showLookups(): number {
  return calls.filter((call) => call.path.startsWith("/shows/")).length;
}

describe("Gestdown search", () => {
  test("asks by TVDB id, episode and language name", async () => {
    const found = await client().search({ ...EPISODE, languages: ["en", "pt-br"] });

    expect(calls.map((call) => call.path)).toEqual([
      `/shows/external/tvdb/${TVDB_ID}`,
      `/subtitles/get/${SHOW}/1/2/English`,
      `/subtitles/get/${SHOW}/1/2/Portuguese (Brazilian)`,
    ]);
    expect(calls.every((call) => call.headers.get("user-agent") === "Cevarr v1.2.3")).toBe(true);
    expect(found?.map((candidate) => [candidate.language, candidate.fileId])).toEqual([
      ["en", "2b6c1b1e-0000-4000-8000-000000000001"],
      ["en", "second"],
      ["pt-br", "2b6c1b1e-0000-4000-8000-000000000001"],
      ["pt-br", "second"],
    ]);
    expect(found?.[0]).toMatchObject({
      provider: "gestdown",
      hearingImpaired: true,
      season: 1,
      episode: 2,
      downloadCount: 7,
    });
  });

  test.each([
    ["es", ["Spanish", "Spanish (Spain)", "Spanish (Latin America)"]],
    ["fr", ["French", "French (Canadian)"]],
    ["no", ["Norwegian"]],
    ["sr", ["Serbian (Latin)", "Serbian (Cyrillic)"]],
    ["pt-br", ["Portuguese (Brazilian)"]],
    ["pt-pt", ["Portuguese"]],
    ["zh-cn", ["Chinese (Simplified)"]],
    ["zh-tw", ["Chinese (Traditional)"]],
  ])("asks for every language a wish for %s accepts", async (wish, names) => {
    const found = await client().search({ ...EPISODE, languages: [wish] });

    const asked = calls.slice(1).map((call) => call.path.split("/").at(-1));
    expect(asked).toEqual(names);
    expect(found).toHaveLength(names.length * 2);
    expect(found?.every((candidate) => languageMeets(candidate.language, wish))).toBe(true);
  });

  test("reads the source and group out of a version", async () => {
    const found = await client().search(EPISODE);

    expect(found?.[0]?.releaseNames).toEqual(["BluRay-REWARD", "Bluray-CtrlHD"]);
    expect(found?.[1]?.releaseNames).toEqual(["DVDRip-ORPHEUS"]);
    const first = found?.[0];
    expect(first && matchLevel(first, "Show.S01E02.1080p.BluRay.x264-REWARD.mkv")).toBe("source");
  });

  test.each([
    ["a movie", { episode: null }],
    ["a series without a TVDB id", { tvdbId: null }],
    ["a language it does not have", { languages: ["xx"] }],
  ])("sends nothing for %s", async (_label, change) => {
    expect(await client().search({ ...EPISODE, ...change })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("keeps a show id for a day", async () => {
    const source = client();

    await source.search(EPISODE);
    await source.search(EPISODE);
    expect(showLookups()).toBe(1);
    clock += 25 * 60 * 60 * 1000;
    await source.search(EPISODE);
    expect(showLookups()).toBe(2);
  });

  test("finds nothing for a show it does not have", async () => {
    handler = (): Response => new Response("", { status: 404 });

    expect(await client().search(EPISODE)).toEqual([]);
  });

  test.each([
    ["a 403", new Response("no", { status: 403 }), "blocked"],
    [
      "a challenge",
      new Response("wait", { status: 503, headers: { "cf-mitigated": "challenge" } }),
      "blocked",
    ],
    ["a web page", new Response("<html>", { headers: { "content-type": "text/html" } }), "blocked"],
    [
      "a 429",
      new Response("", { status: 429, headers: { "content-type": "text/html" } }),
      "rateLimited",
    ],
    ["a server error", new Response("", { status: 502 }), "unavailable"],
  ])("pauses after %s", async (_label, answer, kind) => {
    handler = (): Response => answer.clone();
    const source = client();

    await expect(source.search(EPISODE)).rejects.toMatchObject({ kind });
    expect(source.state()).toMatchObject({ status: "parked", kind });
    await expect(source.search(EPISODE)).rejects.toMatchObject({ kind });
    expect(calls).toHaveLength(1);
  });

  test("does not pause while a show is refreshed", async () => {
    handler = (): Response => new Response("", { status: 423 });
    const source = client();

    await expect(source.search(EPISODE)).rejects.toMatchObject({ kind: "badResponse" });
    expect(source.state().status).toBe("ready");
  });

  test("does not follow a redirect to another host", async () => {
    handler = (): Response => Response.redirect("https://10.0.0.1/shows", 302);

    await expect(client().search(EPISODE)).rejects.toMatchObject({ kind: "badResponse" });
    expect(calls).toHaveLength(1);
  });
});

describe("Gestdown download", () => {
  test("builds the address from the subtitle id", async () => {
    const { bytes } = await client().download("second");

    expect(calls.map((call) => call.path)).toEqual(["/subtitles/download/second"]);
    expect(new TextDecoder().decode(bytes)).toContain("Hi");
  });

  test("sends nothing for an id that is not one", async () => {
    await expect(client().download("../shows")).rejects.toMatchObject({ kind: "notFound" });
    expect(calls).toEqual([]);
  });

  test("refuses a redirect to a private address", async () => {
    handler = (): Response => Response.redirect("https://10.0.0.1/file", 302);

    await expect(client().download("second")).rejects.toMatchObject({ kind: "linkHost" });
    expect(calls).toHaveLength(1);
  });

  test("pauses the source on a challenge", async () => {
    handler = (): Response =>
      new Response("", { status: 403, headers: { "cf-mitigated": "challenge" } });
    const source = client();

    await expect(source.download("second")).rejects.toMatchObject({ kind: "blocked" });
    expect(source.state()).toMatchObject({ status: "parked", kind: "blocked" });
  });
});
