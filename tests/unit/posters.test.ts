import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPosters, posterHref } from "../../src/core/metadata/posters";
import type { Posters } from "../../src/core/metadata/posters";
import { posterRoutes } from "../../src/ui/routes/poster-routes";
import { createLogger } from "../../src/core";
import { discardLogLine } from "../fixtures/logs";

const logger = createLogger({ level: "error", sink: discardLogLine });
const DAY = 24 * 60 * 60 * 1000;

let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "cevarr-posters-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function setup(status = 200): { readonly posters: Posters; readonly urls: string[]; readonly clock: { time: number } } {
  const urls: string[] = [];
  const clock = { time: Date.now() };
  const posters = createPosters({
    directory,
    now: () => clock.time,
    fetch: Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0]) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return new Response("picture", { status, headers: { "content-type": "image/jpeg" } });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  });
  return { posters, urls, clock };
}

test("a poster is fetched once and then served from disk", async () => {
  const { posters, urls } = setup();
  const app = posterRoutes(posters, logger);
  const ask = async (): Promise<Response> => app.handle(new Request("http://localhost/posters/w342/aB1.jpg"));

  const first = await ask();
  expect(await first.text()).toBe("picture");
  expect(first.headers.get("cache-control")).toContain("immutable");
  await ask();

  expect(urls).toEqual(["https://image.tmdb.org/t/p/w342/aB1.jpg"]);
  expect(await readdir(directory)).toEqual(["w342-aB1.jpg"]);
});

test("a plain mark stands in for a poster that is not there", async () => {
  const app = posterRoutes(setup(404).posters, logger);
  const response = await app.handle(new Request("http://localhost/posters/w342/aB1.jpg"));
  expect(response.headers.get("content-type")).toBe("image/svg+xml");
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test.each([
  ["w342", "../secret.jpg"],
  ["w342", "a.svg"],
  ["original", "aB1.jpg"],
  ["..", "aB1.jpg"],
])("nothing is asked for %s and %s", async (size, file) => {
  const { posters, urls } = setup();
  expect(await posters.posterFor(size, file)).toBeNull();
  expect(urls).toEqual([]);
});

test("a copy goes after six months, a newer one stays", async () => {
  const { posters, clock } = setup();
  expect(await posters.removeOld()).toBe(0);
  await posters.posterFor("w92", "aB1.jpg");
  clock.time += 179 * DAY;
  expect(await posters.removeOld()).toBe(0);
  clock.time += 2 * DAY;
  expect(await posters.removeOld()).toBe(1);
  expect(await readdir(directory)).toEqual([]);
});

test("only a poster from TMDB has an address", () => {
  expect(posterHref("/aB1.jpg", "w92")).toBe("/posters/w92/aB1.jpg");
  expect(posterHref("", "w92")).toBeNull();
  expect(posterHref("https://covers.openlibrary.org/b/id/7-L.jpg", "w92")).toBeNull();
});
