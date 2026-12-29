import { afterEach, expect, spyOn, test } from "bun:test";
import { bootLibraryApp } from "../fixtures/library-app";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

/** TMDB with one movie, number 77. */
function fakeTmdb(): void {
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      // eslint-disable-next-line eslint/require-await -- stands in for fetch
      async (): Promise<Response> =>
        Response.json({ id: 77, title: "Memento", release_date: "2000-10-11", overview: "", runtime: 113 }),
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    network.mockRestore();
  });
}

test.each(["tv", "anime"])("a movie with the TMDB number of a series in %s leaves the series alone", async (module) => {
  fakeTmdb();
  const { db, settings, addSeries, get, post, close } = await bootLibraryApp({ modules: ["movies", module] });
  cleanups.push(close);
  settings.set("metadata.tmdbApiKey", "test-key");
  const id = addSeries("Frieren");
  db.run("UPDATE items SET provider_id = '77', module = ? WHERE id = ?", [module, id]);
  const before = db.query("SELECT * FROM items").all();

  const page = await get("/movies/add/77/configure");
  const refused = await post("/movies/add/77/configure", [
    ["title", "Memento"],
    ["year", "2000"],
    ["monitor", "false"],
    ["rootFolderId", ""],
    ["qualityProfileId", ""],
  ]);

  expect(page.status).toBe(409);
  expect(page.html).toContain("Movie not added");
  expect(page.html).toContain("has the same TMDB number");
  expect(page.html).toContain(`href="/${module}/${String(id)}"`);
  expect(refused.status).toBe(409);
  expect(db.query("SELECT * FROM items").all()).toEqual(before);
  expect(db.query("SELECT * FROM movies").all()).toEqual([]);
});
