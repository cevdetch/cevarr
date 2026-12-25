import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBookCovers } from "../../src/core/books/covers";
import { createCoverArt } from "../../src/core/metadata/cover-art";
import type { CoverArt } from "../../src/core/metadata/cover-art";

const editionId = "11111111-1111-1111-1111-111111111111";
const releaseGroupId = "22222222-2222-2222-2222-222222222222";
const ids = { editionId, releaseGroupId };

let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "cevarr-covers-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface Setup {
  readonly covers: CoverArt;
  readonly urls: string[];
  readonly clock: { time: number };
}

function setup(reply: (url: string) => Response): Setup {
  const urls: string[] = [];
  const clock = { time: 0 };
  const covers = createCoverArt({
    directory,
    now: () => clock.time,
    fetch: (async (url: string) => {
      urls.push(url);
      return reply(url);
    }) as typeof globalThis.fetch,
  });
  return { covers, urls, clock };
}

const image = (type = "image/jpeg", size = 3): Response =>
  new Response(new Uint8Array(size), { headers: { "content-type": type } });
const notFound = (): Response => new Response("no", { status: 404 });

describe("cover art", () => {
  test("stores the edition cover once", async () => {
    const { covers, urls } = setup(() => image());
    const [first, second] = await Promise.all([covers.coverFor(ids), covers.coverFor(ids)]);
    expect(first).toBe(path.join(directory, `release-${editionId}.jpg`));
    expect(second).toBe(first);
    expect(await covers.coverFor(ids)).toBe(first);
    expect(urls).toEqual([`https://coverartarchive.org/release/${editionId}/front-500`]);
    expect(await readdir(directory)).toEqual([`release-${editionId}.jpg`]);
  });

  test("falls back to the release group and remembers a 404 for a day", async () => {
    const { covers, urls, clock } = setup((url) =>
      url.includes("release-group") ? image("image/png") : notFound(),
    );
    const file = path.join(directory, `release-group-${releaseGroupId}.png`);
    expect(await covers.coverFor(ids)).toBe(file);
    expect(await covers.coverFor(ids)).toBe(file);
    expect(urls).toHaveLength(2);
    clock.time = 24 * 60 * 60 * 1000;
    await covers.coverFor(ids);
    expect(urls).toHaveLength(3);
  });

  test("refuses other content types and large images", async () => {
    const { covers } = setup((url) =>
      url.includes("release-group") ? image("image/jpeg", 5 * 1024 * 1024 + 1) : image("text/html"),
    );
    expect(await covers.coverFor(ids)).toBeNull();
    expect(await readdir(directory)).toEqual([]);
  });

  test("never uses an id that is not a UUID", async () => {
    const { covers, urls } = setup(() => image());
    expect(await covers.coverFor({ editionId: "../x", releaseGroupId: "y" })).toBeNull();
    expect(urls).toEqual([]);
  });
});

describe("book covers", () => {
  test("asks Open Library for no blank picture and stores the cover once", async () => {
    const urls: string[] = [];
    const covers = createBookCovers({
      directory,
      userAgent: () => "test",
      fetch: Object.assign(
        // eslint-disable-next-line typescript/prefer-readonly-parameter-types, typescript/require-await -- the fetch signature
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          urls.push(input instanceof Request ? input.url : String(input));
          return image();
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    });

    expect(await covers.coverFor(7)).toBe(path.join(directory, "7.jpg"));
    await covers.coverFor(7);
    expect(urls).toEqual(["https://covers.openlibrary.org/b/id/7-L.jpg?default=false"]);
  });
});
