import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createLogger } from "../../../src/core/logging";
import { languageMeets } from "../../../src/core/languages";
import { SUBTITLE_LANGUAGES } from "../../../src/modules/subtitles/languages";
import type {
  SubtitleProvider,
  SubtitleSearchRequest,
} from "../../../src/modules/subtitles/provider";
import { createSubf2mClient } from "../../../src/modules/subtitles/subf2m";
import { discardLogLine } from "../../fixtures/logs";
import { subtitlePage } from "../../fixtures/subf2m";
import type { PageItem } from "../../fixtures/subf2m";
import { zipOf } from "../../fixtures/zip";

const IMDB = "tt1160419";
const START = Date.parse("2026-01-01T00:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

type Handler = (url: URL) => Response | null;

const calls: { readonly path: string; readonly headers: Headers }[] = [];
const waits: number[] = [];
const unhandled: Handler = () => null;
let handler = unhandled;
let clock = START;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request): Response {
    const url = new URL(request.url);
    calls.push({ path: url.pathname, headers: request.headers });
    return handler(url) ?? subtitlePage("none/english", null);
  },
});

afterAll(async () => {
  await server.stop(true);
});

beforeEach(() => {
  calls.length = 0;
  waits.length = 0;
  handler = unhandled;
  clock = START;
});

function client(): SubtitleProvider {
  return createSubf2mClient({
    enabled: () => true,
    version: "1.2.3",
    logger: createLogger({ level: "error", sink: discardLogLine }),
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    baseUrl: server.url.origin,
    allowLoopbackDownloads: true,
  });
}

/** Serves these pages, by `slug/language`, all for the same title. */
function serve(pages: Record<string, readonly PageItem[]>): void {
  handler = (url): Response | null => {
    const path = url.pathname.replace("/subtitles/", "");
    const items = pages[path];
    return items === undefined ? null : subtitlePage(path, IMDB, items);
  };
}

const MOVIE: SubtitleSearchRequest = {
  tmdbId: "438631",
  imdbId: IMDB,
  title: "Dune",
  year: 2021,
  episode: null,
  languages: ["tr"],
  moviehash: null,
};

const SERIES: SubtitleSearchRequest = {
  ...MOVIE,
  title: "Breaking Bad",
  year: 2008,
  episode: { season: 1, episode: 2 },
};

function paths(): string[] {
  return calls.map((call) => call.path.replace("/subtitles/", ""));
}

describe("Subf2m search", () => {
  test("reads the items of the title's page", async () => {
    serve({
      "dune-2021/turkish": [
        { id: 1, releases: ["Dune.2021.1080p.WEB-DL-FLUX", "Dune &amp; more"] },
        { id: 2, releases: ["Dune.2021.BluRay"], rating: "bad rated" },
        { id: 3, releases: ["Dune.2021.BluRay"], href: "/subtitles/other/turkish/3" },
        { id: 4, releases: ["Dune.2021.BluRay"], href: "https://example.com/4" },
        { id: 5, releases: ["Dune.2021.1080p.BluRay Forced"], rating: "positive rated" },
      ],
    });

    const found = await client().search(MOVIE);

    expect(paths()).toEqual(["dune-2021/turkish"]);
    expect(calls[0]?.headers.get("user-agent")).toBe("Cevarr v1.2.3");
    expect(found?.map((candidate) => [candidate.fileId, candidate.forced])).toEqual([
      ["dune-2021/turkish/1", false],
      ["dune-2021/turkish/5", true],
    ]);
    expect(found?.[0]).toMatchObject({
      provider: "subf2m",
      language: "tr",
      releaseName: "Dune.2021.1080p.WEB-DL-FLUX",
      releaseNames: ["Dune.2021.1080p.WEB-DL-FLUX", "Dune & more"],
      season: null,
      episode: null,
      fileCount: 1,
      hashMatch: false,
    });
  });

  test("builds the address from the title, with and without the year", async () => {
    await client().search({ ...MOVIE, title: "Amélie & the Devil's Own - Part 2" });

    expect(paths()).toEqual([
      "amelie-and-the-devils-own-part-2-2021/turkish",
      "amelie-and-the-devils-own-part-2/turkish",
    ]);
  });

  test("tries a movie's title without the part after a colon last", async () => {
    serve({ "dune-2021/turkish": [{ id: 1, releases: ["Dune.2021.BluRay"] }] });

    const found = await client().search({ ...MOVIE, title: "Dune: Part One" });

    expect(paths()).toEqual([
      "dune-part-one-2021/turkish",
      "dune-part-one/turkish",
      "dune-2021/turkish",
    ]);
    expect(found).toHaveLength(1);
  });

  test("takes only the page that carries the title's IMDb id, and remembers it", async () => {
    handler = (url): Response =>
      url.pathname.startsWith("/subtitles/dune-2021/")
        ? subtitlePage("dune-2021/turkish", "tt11604190", [{ id: 1, releases: ["Dune"] }])
        : subtitlePage("dune/turkish", IMDB, [{ id: 2, releases: ["Dune"] }]);
    const source = client();

    const first = await source.search(MOVIE);
    const second = await source.search(MOVIE);

    expect(first?.map((candidate) => candidate.fileId)).toEqual(["dune/turkish/2"]);
    expect(second).toEqual(first);
    expect(paths()).toEqual(["dune-2021/turkish", "dune/turkish", "dune/turkish"]);
  });

  test("keeps the other languages when one has no page", async () => {
    handler = (url): Response => {
      const path = url.pathname.replace("/subtitles/", "");
      return path.endsWith("/english")
        ? subtitlePage(path, IMDB, [{ id: 1, releases: ["Dune"] }])
        : new Response("", { status: 404 });
    };
    const source = client();
    const wanted = { ...MOVIE, languages: ["ar", "en", "tr"] };

    const first = await source.search(wanted);
    const second = await source.search(wanted);

    expect(first?.map((candidate) => candidate.fileId)).toEqual(["dune-2021/english/1"]);
    expect(second).toEqual(first);
    expect(paths()).toEqual([
      "dune-2021/arabic",
      "dune-2021/english",
      "dune-2021/turkish",
      "dune-2021/english",
    ]);
  });

  test("remembers for a day that a title has no page", async () => {
    handler = (): Response => new Response("", { status: 404 });
    const source = client();

    expect(await source.search(MOVIE)).toEqual([]);
    clock += 23 * HOUR_MS;
    expect(await source.search(MOVIE)).toEqual([]);
    expect(calls).toHaveLength(2);
    clock += 2 * HOUR_MS;
    await source.search(MOVIE);
    expect(calls).toHaveLength(4);
  });

  test.each([
    ["without an IMDb id", { imdbId: null }],
    ["without a title", { title: null }],
    ["for a language the site lacks", { languages: ["af"] }],
    ["for a season past the twentieth", { episode: { season: 21, episode: 1 } }],
    ["for specials", { episode: { season: 0, episode: 1 } }],
  ])("asks nothing %s", async (_, change) => {
    expect(await client().search({ ...MOVIE, ...change })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("leaves a second between requests", async () => {
    serve({ "dune-2021/turkish": [], "dune-2021/english": [], "dune-2021/french": [] });

    await client().search({ ...MOVIE, languages: ["tr", "en", "fr"] });

    expect(waits).toEqual([1000, 1000]);
  });

  test.each([
    ["pt-br", ["brazillian-portuguese"]],
    ["pt-pt", ["portuguese"]],
    ["zh-cn", ["chinese-bg-code"]],
    ["zh-tw", ["chinese-bg-code"]],
    ["fa", ["farsi_persian"]],
  ])("asks for %s on %p", async (language, pages) => {
    serve(
      Object.fromEntries(pages.map((page) => [`dune-2021/${page}`, [{ id: 1, releases: [] }]])),
    );

    const found = await client().search({ ...MOVIE, languages: [language] });

    expect(paths()).toEqual(pages.map((page) => `dune-2021/${page}`));
    expect(found?.every((candidate) => languageMeets(candidate.language, language))).toBe(true);
  });

  test("gives each wish only subtitles that meet it", async () => {
    handler = (url): Response => {
      const path = url.pathname.replace("/subtitles/", "");
      return subtitlePage(path, IMDB, [{ id: 1, releases: ["Dune"] }]);
    };
    const source = client();
    let served = 0;

    for (const { code } of SUBTITLE_LANGUAGES) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one search at a time
      const found = await source.search({ ...MOVIE, languages: [code] });
      served += found === null ? 0 : 1;
      expect(found?.every((candidate) => languageMeets(candidate.language, code)) ?? true).toBe(
        true,
      );
    }

    // One wish for each of the site's languages, and a second one for Chinese.
    expect(served).toBe(44);
  });

  test("builds season addresses and takes the episode and packs", async () => {
    serve({
      "breaking-bad-2008-first-season/turkish": [
        { id: 1, releases: ["Breaking.Bad.S01E02.720p", "Breaking.Bad.S01E03.720p"] },
        { id: 2, releases: ["Breaking.Bad.S01.720p.BluRay.x264-DEMAND"] },
        { id: 3, releases: ["Breaking Bad Complete Series"] },
        { id: 4, releases: ["braking  bad  1  sezon"] },
        { id: 5, releases: ["Breaking.Bad.S01E03"] },
        { id: 6, releases: ["Breaking.Bad.S02"] },
        { id: 7, releases: ["Breaking.Bad.S01-S05"] },
        { id: 8, releases: [] },
      ],
    });

    const found = await client().search(SERIES);

    expect(paths()).toEqual([
      "breaking-bad-first-season/turkish",
      "breaking-bad-2008-first-season/turkish",
    ]);
    expect(found?.map((candidate) => candidate.fileId)).toEqual(
      [1, 2, 3].map((id) => `breaking-bad-2008-first-season/turkish/${id}#s01e02`),
    );
    expect(found?.[0]).toMatchObject({
      season: 1,
      episode: 2,
      releaseNames: ["Breaking.Bad.S01E02.720p"],
    });
  });

  test.each([
    ["a 403", new Response("", { status: 403 }), "blocked"],
    [
      "a challenge",
      new Response("", { status: 503, headers: { "cf-mitigated": "challenge" } }),
      "blocked",
    ],
    ["a 429", new Response("", { status: 429 }), "rateLimited"],
    ["a 502", new Response("", { status: 502 }), "unavailable"],
  ])("pauses after %s", async (_, response, kind) => {
    handler = (): Response => response.clone();
    const source = client();

    await expect(source.search(MOVIE)).rejects.toMatchObject({ kind });

    expect(source.state()).toMatchObject({ status: "parked", kind });
    expect(calls).toHaveLength(1);
  });

  test("does not follow a redirect to another host", async () => {
    handler = (): Response => Response.redirect("http://192.0.2.1/elsewhere", 302);

    await expect(client().search(MOVIE)).rejects.toMatchObject({ kind: "badResponse" });
  });
});

/** A download that redirects to this file. */
function file(archive: Uint8Array): Handler {
  return (url) =>
    url.pathname.endsWith("/download")
      ? Response.redirect(`${server.url.origin}/files/archive.zip`, 302)
      : new Response(new Uint8Array(archive), { headers: { "content-type": "application/zip" } });
}

describe("Subf2m download", () => {
  const PACK = "breaking-bad-first-season/turkish/7#s01e02";

  test("takes the wanted episode out of a pack", async () => {
    handler = file(zipOf(["S01E01.srt", "S01E02.srt"]));

    const { bytes } = await client().download(PACK);

    expect(new TextDecoder().decode(bytes)).toBe("S01E02.srt");
    expect(paths()).toEqual(["breaking-bad-first-season/turkish/7/download", "/files/archive.zip"]);
    expect(waits).toEqual([1000]);
  });

  test("refuses a zip file that does not give one subtitle", async () => {
    handler = file(zipOf(["a.srt", "b.srt"]));

    await expect(client().download("dune-2021/turkish/7")).rejects.toMatchObject({
      kind: "refused",
    });
  });

  test("refuses a redirect to a private address", async () => {
    handler = (): Response => Response.redirect("https://192.168.0.1/archive.zip", 302);

    await expect(client().download(PACK)).rejects.toMatchObject({ kind: "linkHost" });
    expect(calls).toHaveLength(1);
  });

  test("pauses on a web page in place of the file", async () => {
    handler = (): Response => subtitlePage("none/english", null);
    const source = client();

    await expect(source.download(PACK)).rejects.toMatchObject({ kind: "blocked" });
    expect(source.state()).toMatchObject({ status: "parked", kind: "blocked" });
  });

  test.each(["", "../../etc/1", "dune/turkish/1/..", "dune/turkish/x"])(
    "asks nothing for the id %p",
    async (fileId) => {
      await expect(client().download(fileId)).rejects.toMatchObject({ kind: "notFound" });
      expect(calls).toEqual([]);
    },
  );
});
