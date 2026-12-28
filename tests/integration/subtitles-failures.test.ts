/* eslint-disable import/max-dependencies -- integration test drives the module with the real client */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";
import { createOpenSubtitlesClient } from "../../src/modules/subtitles/opensubtitles";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import {
  createSubtitleLibrary,
  providerIdFor,
  RELEASE,
  sidecar,
  subtitleBody,
} from "../fixtures/subtitles";

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const NEWEST = providerIdFor("Newest");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

/** How requests for the newest file go wrong; its ids all start with its title's id. */
interface Failure {
  readonly search?: () => Response;
  readonly link?: (fileId: string) => string;
  readonly file?: (url: URL) => Response;
  readonly refusesWrite?: boolean;
}

interface Simulation {
  /** When each download of the newest file was asked for. */
  readonly posts: number[];
  readonly written: string[];
}

/** Ten days of runs, six hours apart, against a provider that never leaves the process. */
async function simulate(failing: Failure): Promise<Simulation> {
  const library = createSubtitleLibrary();
  cleanups.push(library.close);
  const videos: string[] = [];
  for (const title of ["Older1", "Older2", "Older3", "Newest"]) {
    // eslint-disable-next-line eslint/no-await-in-loop -- the newest has to be imported last
    videos.push(await library.importVideo(library.addMovie(title)));
  }
  const newestFolder = path.dirname(videos.at(-1) ?? "");
  cleanups.push(() => {
    chmodSync(newestFolder, 0o755);
  });
  library.wishLanguages("en");
  const clock = { now: Date.now() };
  const posts: number[] = [];

  function searchAnswer(tmdbId: string): Response {
    if (tmdbId === NEWEST && failing.search !== undefined) {
      return failing.search();
    }
    const data = [1, 2, 3].map((n) => ({
      attributes: {
        language: "en",
        release: RELEASE,
        files: [{ file_id: Number(tmdbId) * 10 + n }],
      },
    }));
    return Response.json({ total_pages: 1, data });
  }

  function downloadAnswer(fileId: string): Response {
    const bad = fileId.startsWith(NEWEST);
    if (bad) {
      posts.push(clock.now);
    }
    const link = `https://dl.opensubtitles.com/f/${fileId}`;
    return Response.json({
      link: bad ? (failing.link?.(fileId) ?? link) : link,
      remaining: 100,
    });
  }

  function fileAnswer(url: URL): Response {
    const bad = path.basename(url.pathname).startsWith(NEWEST);
    if (bad && failing.refusesWrite === true) {
      chmodSync(newestFolder, 0o555);
    }
    return (bad ? failing.file?.(url) : undefined) ?? new Response(subtitleBody("Downloaded"));
  }

  const fake = async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    switch (url.pathname) {
      case "/api/v1/login": {
        return Response.json({ token: "a.b.c" });
      }
      case "/api/v1/subtitles": {
        return searchAnswer(url.searchParams.get("tmdb_id") ?? "");
      }
      case "/api/v1/download": {
        const body = JSON.parse(init?.body as string) as { file_id: number };
        return downloadAnswer(String(body.file_id));
      }
      default: {
        return fileAnswer(url);
      }
    }
  };
  const provider = createOpenSubtitlesClient({
    credentials: () => ({ username: "admin", password: "pw" }),
    apiKey: "key",
    version: "0.0.0",
    logger: library.logger,
    baseUrl: "https://fake.invalid/api/v1",
    fetch: fake as typeof fetch,
    resolveHost: async () => ["93.184.216.34"],
    sleep: async () => {
      // The fake provider needs no pauses.
    },
    now: () => clock.now,
  });
  const service = createSubtitleService({
    db: library.db,
    settings: library.settings,
    logger: library.logger,
    provider,
    now: () => clock.now,
  });
  cleanups.push(service.stop);

  for (let run = 0; run < 40; run += 1) {
    chmodSync(newestFolder, 0o755);
    // eslint-disable-next-line eslint/no-await-in-loop -- one run follows the other
    await service.runSearch();
    clock.now += 6 * HOUR_MS;
  }
  return { posts, written: videos.filter((video) => existsSync(sidecar(video, "en"))) };
}

const failures: [string, Failure][] = [
  ["the link answers 500", { file: () => new Response(null, { status: 500 }) }],
  [
    "the link redirects in a loop",
    { file: (url) => new Response(null, { status: 302, headers: { location: url.href } }) },
  ],
  ["the link is http", { link: (fileId) => `http://dl.opensubtitles.com/f/${fileId}` }],
  ["the search answers 500", { search: () => new Response(null, { status: 500 }) }],
  ["the write is refused", { refusesWrite: true }],
];

describe("one file that keeps failing for ten days", () => {
  test.each(failures)("%s: the others get their subtitles", async (_name, failing) => {
    const { posts, written } = await simulate(failing);

    expect(written).toHaveLength(3);
    for (const start of posts) {
      const inWeek = posts.filter((post) => post >= start && post < start + WEEK_MS);
      expect(inWeek.length).toBeLessThanOrEqual(2);
    }
  });
});
