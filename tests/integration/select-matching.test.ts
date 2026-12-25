import { afterEach, describe, expect, test } from "bun:test";
import { purgeSnapshot } from "../../src/core/undo";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const opened: LibraryApp[] = [];

/** Snapshots outlive the app, so one that is not undone is dropped. */
function forget(response: Response): void {
  purgeSnapshot(undoPath(response).slice("/undo/".length));
}

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
});

/** More than one page of films, and others of the same name that no film list may touch. */
interface Shelf extends LibraryApp {
  readonly films: readonly number[];
  readonly other: number;
  readonly album: number;
  readonly episode: number;
  /** Monitored items by id, and monitored episodes by negated id. */
  readonly monitored: () => readonly number[];
}

async function boot(modules?: readonly string[]): Promise<Shelf> {
  const app = await bootLibraryApp({ modules });
  opened.push(app);
  const films = Array.from({ length: 30 }, (_, index) =>
    app.addMovie(`Arrival ${String(index + 1).padStart(2, "0")}`),
  );
  const other = app.addMovie("Solaris");
  const album = app.addAlbum("Arrival Songs");
  const seriesId = app.addSeries("Arrival Show");
  const seasonId = app.addSeason(seriesId, 1);
  const episode = app.addEpisode({ seriesId, seasonId, number: 1 });
  const monitored = (): readonly number[] =>
    app.db
      .query<{ id: number }, []>(
        "SELECT id FROM items WHERE monitor = 1 UNION ALL SELECT -id FROM episodes WHERE monitored = 1 ORDER BY 1",
      )
      .all()
      .map((row) => row.id);
  return { ...app, films, other, album, episode, monitored };
}

describe.each([
  ["/movies", "movies"],
  ["/wanted", "wanted items"],
])("the offer on %s", (path, noun) => {
  test("is in the page, out of reach until the script shows it", async () => {
    const app = await boot(["movies"]);

    const { html } = await app.get(path);

    expect(html).toContain('<input type="hidden" name="match" value="all" data-match-all disabled');
    expect(html).toMatch(/data-select-matching="31"[^>]*hidden[^>]*>\s*Select all 31 that match/u);
    expect(html).toMatch(/<div class="bulk-bar__matching" data-matching hidden/u);
    expect(html).toContain(`Unmonitor all 31 ${noun} that match?`);
    expect(html).toContain('data-confirm-label="Unmonitor 31 items"');
    expect(html).toContain("You can undo this");
  });

  test("says how far a search gets, also without the script", async () => {
    const app = await boot(["movies"]);
    app.downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:1",
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const { html } = await app.get(path);

    expect(html).toMatch(
      /<span class="form__hint" data-search-limit="3">\s*At most 10 searches per press\./u,
    );
  });

  test("is not made when one page holds everything", async () => {
    const app = await boot(["movies"]);

    const { html } = await app.get(`${path}?query=solaris`);

    expect(html).not.toContain("data-match-all");
    expect(html).not.toContain("data-select-matching");
  });
});

describe("all that match on a library list", () => {
  const everyArrival = [
    ["match", "all"],
    ["filter", "all"],
    ["query", "arrival"],
    ["monitor", "false"],
  ] as const;

  test("changes every page of the search, nothing else, and undoes as one", async () => {
    const app = await boot();
    const [first = 0] = app.films;
    app.library.updateItemMonitor(first, false);
    const before = app.monitored();

    // Ids that were posted are not read: these belong to other libraries.
    const response = await app.post(`/movies/${String(app.other)}/monitor`, [
      ...everyArrival,
      ["ids", String(app.album)],
      ["ids", String(app.other)],
    ]);

    expect(flashOf(response)).toContain("Monitoring disabled for 30 movies.");
    const after = app.monitored();
    expect(after).toEqual(before.filter((id) => !app.films.includes(id)));
    expect(after).toContain(app.other);
    expect(after).toContain(app.album);

    await app.post(undoPath(response));

    expect(app.monitored()).toEqual(before);
  });

  test("works out the rows when it is sent", async () => {
    const app = await boot();
    const late = app.addMovie("Arrival Late");

    const response = await app.post(`/movies/${String(late)}/monitor`, everyArrival);

    expect(flashOf(response)).toContain("for 31 movies.");
    expect(app.monitored()).not.toContain(late);
    forget(response);
  });

  test.each([
    ["a filter the list does not have", [["filter", "bogus"]]],
    ["no filter", []],
  ] as const)("changes nothing for %s", async (_, filter) => {
    const app = await boot();
    const before = app.monitored();

    const response = await app.post(`/movies/${String(app.other)}/monitor`, [
      ["match", "all"],
      ["monitor", "false"],
      ...filter,
    ]);

    expect(flashOf(response)).toContain("nothing was changed");
    expect(app.monitored()).toEqual(before);
  });

  test("changes nothing when nothing matches any more", async () => {
    const app = await boot();
    const before = app.monitored();

    const response = await app.post(`/movies/${String(app.other)}/monitor`, [
      ["match", "all"],
      ["filter", "available"],
      ["monitor", "false"],
    ]);

    expect(flashOf(response)).toContain("Nothing was selected.");
    expect(app.monitored()).toEqual(before);
  });
});

async function unmonitorAll(app: Shelf, back: string): Promise<Response> {
  const response = await app.post("/wanted/unmonitor", [
    ["match", "all"],
    ["return", back],
  ]);
  return response;
}

describe("all that match on Wanted", () => {
  test("unmonitors every page of the view, nothing else, and undoes as one", async () => {
    const app = await boot();
    const before = app.monitored();

    const response = await unmonitorAll(app, "/wanted?kind=movies&query=arrival&offset=25");

    expect(flashOf(response)).toContain("Unmonitored 30 wanted items.");
    expect(app.monitored()).toEqual(before.filter((id) => !app.films.includes(id)));

    await app.post(undoPath(response));

    expect(app.monitored()).toEqual(before);
  });

  test("takes every library when the view names none", async () => {
    const app = await boot();

    const response = await unmonitorAll(app, "/wanted?query=arrival");

    expect(flashOf(response)).toContain("31 wanted items and 1 wanted episode");
    expect(app.monitored()).toContain(app.other);
    expect(app.monitored()).not.toContain(-app.episode);
    forget(response);
  });

  test.each([
    ["a library that does not exist", "/wanted?kind=books"],
    ["a library that is turned off", "/wanted?kind=music"],
    ["an address that is not the list's", "/movies?query=arrival"],
    ["no address", ""],
  ])("changes nothing for %s", async (_, back) => {
    const app = await boot(["movies", "tv"]);
    const before = app.monitored();

    const response = await unmonitorAll(app, back);

    expect(flashOf(response)).toContain("nothing was changed");
    expect(app.monitored()).toEqual(before);
  });
});

describe.each([
  { module: "tv", noun: "series", changed: "for 31 series.", wanted: "31 wanted episodes" },
  { module: "music", noun: "albums", changed: "for 31 albums.", wanted: "31 wanted items" },
])("all that match in $module", ({ module, noun, changed, wanted }) => {
  /** A full page and one more of this library, beside the films and the other one. */
  async function stocked(): Promise<{ app: Shelf; own: readonly number[]; first: number }> {
    const app = await boot();
    const numbers = Array.from({ length: 30 }, (_, index) => String(index + 1).padStart(2, "0"));
    if (module === "music") {
      const albums = numbers.map((number) => app.addAlbum(`Arrival ${number}`));
      return { app, own: [app.album, ...albums], first: app.album };
    }
    const shows = numbers.map((number) => {
      const seriesId = app.addSeries(`Arrival ${number}`);
      const seasonId = app.addSeason(seriesId, 1);
      return { seriesId, episode: app.addEpisode({ seriesId, seasonId, number: 1 }) };
    });
    const series = app.db
      .query<{ id: number }, []>("SELECT id FROM items WHERE module = 'tv' ORDER BY id")
      .all()
      .map((row) => row.id);
    return {
      app,
      own: [...series, ...shows.map(({ episode }) => -episode), -app.episode],
      first: shows[0]?.seriesId ?? 0,
    };
  }

  test(`changes every one of the ${noun} on the list, and undoes as one`, async () => {
    const { app, own, first } = await stocked();
    const before = app.monitored();

    const response = await app.post(`/${module}/${String(first)}/monitor`, [
      ["match", "all"],
      ["filter", "all"],
      ["query", "arrival"],
      ["monitor", "false"],
    ]);

    expect(flashOf(response)).toContain(changed);
    // The list changes series; their episodes keep their own setting.
    expect(app.monitored()).toEqual(before.filter((id) => id < 0 || !own.includes(id)));
    await app.post(undoPath(response));
    expect(app.monitored()).toEqual(before);
  });

  test("unmonitors every page of Wanted, nothing of another library, and undoes", async () => {
    const { app, own } = await stocked();
    const before = app.monitored();

    const response = await unmonitorAll(app, `/wanted?kind=${module}&query=arrival`);

    expect(flashOf(response)).toContain(wanted);
    const after = app.monitored();
    expect(after.length).toBeLessThan(before.length);
    expect(before.filter((id) => !after.includes(id)).every((id) => own.includes(id))).toBe(true);
    await app.post(undoPath(response));
    expect(app.monitored()).toEqual(before);
  });
});
