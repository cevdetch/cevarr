/* eslint-disable import/max-dependencies -- the page draws on the whole library */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createWanted } from "../../src/core/releases/wanted";
import type { JobsBridge } from "../../src/ui/routes/settings";
import { bootLibraryApp, flashOf, FUTURE, PAST, undoPath } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";

const opened: LibraryApp[] = [];

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
});

async function boot(options?: AppOptions): Promise<LibraryApp> {
  const app = await bootLibraryApp(options);
  opened.push(app);
  return app;
}

/** A series with two missing episodes, two missing movies and a missing album. */
function fill(app: LibraryApp): {
  readonly show: number;
  readonly season: number;
  readonly pilot: number;
  readonly second: number;
  readonly film: number;
  readonly other: number;
  readonly album: number;
} {
  const show = app.addSeries("Severance");
  const season = app.addSeason(show, 1);
  const place = { seriesId: show, seasonId: season };
  const pilot = app.addEpisode(
    { ...place, number: 4 },
    { title: "The You You Are", airDate: "2022-03-04" },
  );
  const second = app.addEpisode({ ...place, number: 5 }, { airDate: "2022-03-11" });
  app.addEpisode({ ...place, number: 6 }, { airDate: FUTURE });
  const film = app.addMovie("Arrival", "2016-11-11");
  const other = app.addMovie("Sicario", "2015-09-18");
  const album = app.addAlbum("Kid A", "2000-10-02");
  app.addMovie("Later", FUTURE);
  app.addMovie("Ignored", "2001-01-01", false);
  return { show, season, pilot, second, film, other, album };
}

/** Jobs with one scheduled search, due at this time or not scheduled. */
function jobsDue(nextRunAt?: string): JobsBridge {
  return {
    list: () => [{ name: "movies.backlog-search", intervalMs: 86_400_000, nextRunAt }],
    isRunning: () => false,
    run: async (): Promise<void> => {
      await Promise.resolve();
    },
    listRuns: () => [],
  };
}

async function queriesFor(app: LibraryApp): Promise<number> {
  const spy = spyOn(app.db, "query");
  await app.get("/wanted");
  const { length } = spy.mock.calls;
  spy.mockRestore();
  return length;
}

/** The titles of the rows, in order. */
function titles(html: string): string[] {
  return [...html.matchAll(/<tr id="wanted-\d[^>]*>.*?<a[^>]*>(?<title>.*?)<\/a>/gsu)].map(
    (match) => (match.groups?.title ?? "").replaceAll(/<[^>]*>/gu, ""),
  );
}

/** The count on a filter chip. */
function chip(html: string, label: string): number {
  const found = new RegExp(`class="chip[^"]*"[^>]*>\\s*${label}\\s*<span[^>]*>(\\d+)<`, "u").exec(
    html,
  );
  return Number(found?.[1] ?? Number.NaN);
}

describe("the wanted page", () => {
  test("lists movies, episodes and albums that are wanted, newest first", async () => {
    const app = await boot();
    const { show, season, pilot, film } = fill(app);

    const { status, html } = await app.get("/wanted");

    expect(status).toBe(200);
    expect(titles(html)).toEqual([
      "Severance S01E05",
      "Severance S01E04",
      "Arrival",
      "Sicario",
      "Kid A",
    ]);
    expect(html).toContain("The You You Are");
    expect(html).toContain(
      `href="/tv/${String(show)}?season=${String(season)}#episode-${String(pilot)}"`,
    );
    expect(html).toContain(`href="/movies/${String(film)}"`);
    expect(html).toContain("4 Mar 2022");
    expect(html).toContain("No search recorded yet.");
  });

  test("sorts by title", async () => {
    const app = await boot();
    fill(app);

    const { html } = await app.get("/wanted?sort=title");

    expect(titles(html)).toEqual([
      "Arrival",
      "Kid A",
      "Severance S01E04",
      "Severance S01E05",
      "Sicario",
    ]);
  });

  test("leaves out what is in flight", async () => {
    const app = await boot();
    const { film } = fill(app);
    const client = app.insert("download_clients", {
      name: "qBittorrent",
      type: "qbittorrent",
      base_url: "http://127.0.0.1:1",
      created_at: PAST,
      updated_at: PAST,
    });
    app.insert("downloads", {
      item_id: film,
      download_client_id: client,
      release_title: "Arrival 2016 1080p WEB-DL",
      client_id: "1",
      status: "downloading",
      grabbed_at: PAST,
      updated_at: PAST,
    });

    const { html } = await app.get("/wanted");

    expect(titles(html)).not.toContain("Arrival");
  });

  test("filters by kind and title, with counts that match the dashboard and libraries", async () => {
    const app = await boot();
    const { show } = fill(app);
    const wanted = createWanted({ db: app.db, settings: app.settings });

    const all = await app.get("/wanted");
    const dashboard = await app.get("/");

    const kinds = [
      ["Movies", "movies", "movies"],
      ["TV", "tv", "episodes"],
      ["Music", "music", "albums"],
    ] as const;
    const pages = await Promise.all(
      kinds.map(async ([, module]) => app.get(`/wanted?kind=${module}`)),
    );
    for (const [index, [label, module, noun]] of kinds.entries()) {
      const count = wanted.missing(module).length;
      expect(chip(all.html, label)).toBe(count);
      expect(dashboard.html).toContain(
        `Wanted ${noun}</span><span class="stat__value">${String(count)}</span>`,
      );
      expect(dashboard.html).toContain(`href="/wanted?kind=${module}"`);
      expect(titles(pages[index]?.html ?? "")).toHaveLength(count);
    }
    expect(chip(all.html, "All")).toBe(5);
    const library = await app.get("/tv?filter=wanted");
    expect(library.html).toContain(`/tv/${String(show)}`);

    const found = await app.get("/wanted?kind=tv&query=you+are");
    expect(titles(found.html)).toEqual(["Severance S01E04"]);
    expect(found.html).toContain('href="/wanted?kind=movies&amp;query=you+are"');
  });

  test("escapes titles and the title filter", async () => {
    const app = await boot();
    app.addMovie('<img src="x">');
    const show = app.addSeries("<b>Show</b>");
    const season = app.addSeason(show, 1);
    app.addEpisode({ seriesId: show, seasonId: season, number: 1 }, { title: "<i>Pilot</i>" });

    const { html } = await app.get("/wanted");
    const filtered = await app.get(`/wanted?query=${encodeURIComponent('"><script>')}`);

    expect(html).not.toContain("<img src");
    expect(html).not.toContain("<b>Show</b>");
    expect(html).not.toContain("<i>Pilot</i>");
    expect(html).toContain("&lt;i&gt;Pilot&lt;/i&gt;");
    expect(filtered.html).not.toContain('"><script>');
  });

  test("pages a long list and keeps an offset past the end on the last page", async () => {
    const app = await boot();
    for (let number = 1; number <= 30; number += 1) {
      app.addMovie(`Film ${String(number).padStart(2, "0")}`);
    }

    const first = await app.get("/wanted?sort=title");
    const past = await app.get("/wanted?sort=title&offset=500");

    expect(titles(first.html)).toHaveLength(25);
    expect(first.html).toContain('href="/wanted?sort=title&amp;offset=25"');
    expect(titles(past.html)).toHaveLength(5);
    expect(past.html).toContain("Showing 26–30 of 30");
  });

  test("says when the library is empty, nothing is wanted or nothing matches", async () => {
    const app = await boot();
    const empty = await app.get("/wanted");
    expect(empty.html).toContain("Nothing in the library yet");

    const film = app.addMovie("Arrival");
    app.addFile(film, "Arrival.mkv");
    const done = await app.get("/wanted");
    expect(done.html).toContain("Nothing is wanted");

    app.addMovie("Sicario");
    const unmatched = await app.get("/wanted?query=zzz");
    const otherKind = await app.get("/wanted?kind=music");
    expect(unmatched.html).toContain("No wanted items match");
    expect(otherKind.html).toContain("No wanted items match");
  });

  test("leaves out modules that are off", async () => {
    const app = await boot({ modules: ["movies"] });
    fill(app);

    const { html } = await app.get("/wanted");

    expect(titles(html)).toEqual(["Arrival", "Sicario"]);
    expect(html).not.toContain("kind=tv");
    expect(html).not.toContain("kind=music");
  });

  test("says when no download client or indexer is enabled", async () => {
    const app = await boot();
    fill(app);

    const { html } = await app.get("/wanted");

    expect(html).toContain("No download client is enabled");
    expect(html).toContain("No indexer is enabled");
  });

  test("shows what the last search came to", async () => {
    const app = await boot();
    const { film, show, pilot } = fill(app);
    for (const [itemId, episodeId] of [
      [film, null],
      [show, pilot],
    ] as const) {
      app.insert("search_outcomes", {
        item_id: itemId,
        episode_id: episodeId,
        searched_at: "2026-02-03T10:00:00.000Z",
        source: "backlog",
        found: 0,
        rejected: 0,
        failed: 0,
        failed_indexers: "[]",
      });
    }

    const { html } = await app.get("/wanted");

    expect(html).toContain("Last scheduled search");
    expect(html).toContain("no releases found.");
    expect(html).toContain("Searched 3 Feb 2026: no releases");
  });

  test("says when the scheduled search runs next, or that it is off", async () => {
    const on = await boot({ jobs: jobsDue("2099-03-04T05:00:00.000Z") });
    const off = await boot({ jobs: jobsDue() });
    fill(on);
    fill(off);

    const next = await on.get("/wanted");
    const none = await off.get("/wanted");

    expect(next.html).toContain("Scheduled search runs next 4 Mar 2099");
    expect(none.html).toContain("Scheduled search is off.");
    expect(next.html).toContain('href="/settings?section=jobs"');
  });

  test("offers the actions of the item page", async () => {
    const app = await boot();
    const { show, pilot, film } = fill(app);

    const { html } = await app.get("/wanted");

    expect(html).toContain(`action="/movies/${String(film)}/auto-search"`);
    expect(html).toContain(`href="/movies/${String(film)}/search?query=Arrival+2020&return=`);
    // Each row is searched for by hand with the way back to its place in the list.
    expect(html).toMatch(/query=Arrival\+2020&return=%2Fwanted%23[\w\-]+"/v);
    expect(html).toContain(`action="/tv/${String(show)}/auto-search"`);
    expect(html).toContain(`name="episode" value="${String(pilot)}"`);
    expect(html).toContain(
      `href="/tv/${String(show)}/search?episode=${String(pilot)}&query=Severance+S01E04&return=`,
    );
    expect(html).toContain('name="return" value="/wanted#wanted-list"');
  });

  test("links to manual search with the words to search for", async () => {
    const app = await boot();
    const { album } = fill(app);
    const odd = app.addMovie('"Odd" & <Sons>', PAST);
    const show = app.addSeries("Mapped");
    const episode = app.addEpisode({ seriesId: show, seasonId: app.addSeason(show, 2), number: 1 });
    app.db
      .query("UPDATE episodes SET tvdb_season_number = 3, tvdb_episode_number = 7 WHERE id = ?")
      .run(episode);

    const { html } = await app.get("/wanted");

    expect(html).toContain(`href="/music/${String(album)}/search?query=Artist+Kid+A&return=`);
    expect(html).toContain(
      `href="/movies/${String(odd)}/search?query=%22Odd%22+%26+%3CSons%3E+2020&return=`,
    );
    expect(html).toContain(
      `href="/tv/${String(show)}/search?episode=${String(episode)}&query=Mapped+S03E07&return=`,
    );
  });

  test("answers quickly, with the same queries however large the library is", async () => {
    const small = await boot();
    fill(small);
    const large = await boot();
    large.db.transaction(() => {
      for (let number = 0; number < 2000; number += 1) {
        large.addMovie(`Film ${String(number)}`);
      }
      for (let number = 0; number < 300; number += 1) {
        const show = large.addSeries(`Show ${String(number)}`);
        const season = large.addSeason(show, 1);
        for (let episode = 1; episode <= 10; episode += 1) {
          large.addEpisode({ seriesId: show, seasonId: season, number: episode });
        }
      }
    })();
    const started = performance.now();
    const { html } = await large.get("/wanted");
    const elapsed = performance.now() - started;

    expect(chip(html, "All")).toBe(5000);
    expect(elapsed).toBeLessThan(1500);
    expect(await queriesFor(large)).toBe(await queriesFor(small));
  });
});

// The phone cards change how rows and cells are displayed, which can drop the roles they imply.
describe("episodes of one series", () => {
  test("stand under the series name, with a count and a way to select them", async () => {
    const app = await boot();
    const { show, pilot } = fill(app);

    const { html } = await app.get("/wanted");

    const heading = new RegExp(
      `<tr[^>]*class="table__group"[^>]*>.*?<a href="/tv/${String(show)}">Severance</a>.*?</tr>`,
      "su",
    ).exec(html)?.[0];
    expect(heading).toContain("2 episodes");
    expect(heading).toContain(`data-select-group="${String(show)}"`);
    expect(heading).toContain("Select shown");
    expect(html).toContain('<span class="visually-hidden">Severance </span>S01E04');
    expect(html).toContain(`value="episode:${String(pilot)}"`);
    expect(html.split(`data-group="${String(show)}"`)).toHaveLength(3);
    expect(html.match(/<table/gu)).toHaveLength(1);
    expect(html.match(/class="table__group"/gu)).toHaveLength(1);
  });

  test("are brought together on the page, and the count says when some are elsewhere", async () => {
    const app = await boot();
    const show = app.addSeries('Severance <"2022">');
    const season = app.addSeason(show, 1);
    const place = { seriesId: show, seasonId: season };
    app.addEpisode({ ...place, number: 1 }, { airDate: "2022-03-01" });
    app.addMovie("Arrival", "2022-02-01");
    app.addEpisode({ ...place, number: 2 }, { airDate: "2022-01-01" });
    for (let number = 3; number <= 30; number += 1) {
      app.addEpisode({ ...place, number }, { airDate: "2000-01-01" });
    }

    const { html } = await app.get("/wanted");

    const names = titles(html);
    expect(names).toHaveLength(25);
    expect(names.at(-1)).toContain("Arrival");
    expect(html).toContain("24 of 30 episodes on this page");
    expect(html).not.toContain('Severance <"2022">');
  });

  test("need no heading when one is listed", async () => {
    const app = await boot();
    const show = app.addSeries("Severance");
    const season = app.addSeason(show, 1);
    app.addEpisode({ seriesId: show, seasonId: season, number: 1 }, { airDate: "2022-03-01" });

    const { html } = await app.get("/wanted");

    expect(html).not.toContain("table__group");
    expect(titles(html)).toEqual(["Severance S01E01"]);
  });
});

test("keeps the table roles stated, for the card layout on phones", async () => {
  const app = await boot();
  fill(app);

  const { html } = await app.get("/wanted");

  const table =
    /<div class="table-wrap table-wrap--cards table-wrap--wanted.*?<\/table>/su.exec(html)?.[0] ??
    "";
  const tags = [...table.matchAll(/<(?<tag>table|thead|tbody|tr|th|td)\b(?<rest>[^>]*)>/gu)];
  const roles: Record<string, string> = {
    table: "table",
    thead: "rowgroup",
    tbody: "rowgroup",
    tr: "row",
    th: "columnheader",
    td: "cell",
  };
  expect(tags.length).toBeGreaterThan(20);
  for (const found of tags) {
    expect(found.groups?.rest).toContain(`role="${roles[found.groups?.tag ?? ""] ?? ""}"`);
  }
});

describe("returning from Search and grab", () => {
  test("goes back to the list it was pressed in", async () => {
    const app = await boot();
    const { film, show, pilot } = fill(app);

    const movie = await app.post(`/movies/${String(film)}/auto-search`, [
      ["return", "/wanted?kind=movies&query=a+b%26c#wanted-list"],
    ]);
    const episode = await app.post(`/tv/${String(show)}/auto-search`, [
      ["episode", String(pilot)],
      ["return", "/wanted?offset=25#wanted-3-4"],
    ]);

    expect(movie.status).toBe(303);
    expect(movie.headers.get("location")).toBe("/wanted?kind=movies&query=a+b%26c#wanted-list");
    expect(episode.headers.get("location")).toBe("/wanted?offset=25#wanted-3-4");
  });

  test("goes back to the list for an album", async () => {
    const app = await boot();
    const { album } = fill(app);

    const response = await app.post(`/music/${String(album)}/auto-search`, [
      ["return", "/wanted?kind=music#wanted-list"],
    ]);
    const elsewhere = await app.post(`/music/${String(album)}/auto-search`, [
      ["return", "https://example.com"],
    ]);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/wanted?kind=music#wanted-list");
    expect(elsewhere.headers.get("location")).toBe(`/music/${String(album)}`);
  });

  test("ignores any other address", async () => {
    const app = await boot();
    const { film } = fill(app);

    const addresses = [
      "https://example.com/wanted",
      "//example.com/wanted",
      "/wanted/../settings",
      "/wantedness",
      "/settings",
      "/wanted?x=1\r\nSet-Cookie: a=b",
    ];
    const responses = await Promise.all(
      addresses.map(async (address) =>
        app.post(`/movies/${String(film)}/auto-search`, [["return", address]]),
      ),
    );

    expect(responses.map((response) => response.headers.get("location"))).toEqual(
      addresses.map(() => `/movies/${String(film)}`),
    );
  });
});

describe("unmonitoring selected rows", () => {
  test("unmonitors only the selected wanted rows, and can be undone", async () => {
    const app = await boot();
    const { film, show, pilot, second } = fill(app);
    const wanted = createWanted({ db: app.db, settings: app.settings });

    const response = await app.post("/wanted/unmonitor", [
      ["ids", `item:${String(film)}`],
      ["ids", `episode:${String(pilot)}`],
      ["return", "/wanted?sort=title"],
    ]);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/wanted?sort=title");
    expect(flashOf(response)).toContain("Unmonitored 1 wanted item and 1 wanted episode.");
    expect(wanted.missing("tv")).toEqual([{ itemId: show, episodeId: second }]);
    expect(wanted.missing("movies")).toHaveLength(1);
    expect(app.library.findItemById(show)?.monitor).toBe(true);

    const undone = await app.post(undoPath(response), []);

    expect(undone.headers.get("location")).toBe("/wanted?sort=title");
    expect(wanted.missing("tv")).toHaveLength(2);
    expect(wanted.missing("movies")).toHaveLength(2);
  });

  test("ignores rows that are not listed and refuses another return address", async () => {
    const app = await boot({ modules: ["movies"] });
    const { album, pilot } = fill(app);

    const response = await app.post("/wanted/unmonitor", [
      ["ids", `item:${String(album)}`],
      ["ids", `episode:${String(pilot)}`],
      ["ids", "item:999999"],
      ["ids", "nonsense"],
      ["return", "https://example.com"],
    ]);

    expect(response.headers.get("location")).toBe("/wanted");
    expect(flashOf(response)).toContain("Nothing was selected.");
    expect(app.library.findItemById(album)?.monitor).toBe(true);
  });

  test("needs the CSRF token", async () => {
    const app = await boot({ auth: true });
    const { film } = fill(app);
    const signedIn = await app.post("/login", [
      ["username", "admin"],
      ["password", "correct-horse"],
    ]);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0] ?? "")
      .join("; ");

    const response = await app.post("/wanted/unmonitor", [["ids", `item:${String(film)}`]], {
      cookie,
    });

    expect(response.status).toBe(403);
    expect(app.library.findItemById(film)?.monitor).toBe(true);
  });
  test("needs the CSRF token to search the selected rows", async () => {
    const app = await boot({ auth: true });
    const { film } = fill(app);
    const signedIn = await app.post("/login", [
      ["username", "admin"],
      ["password", "correct-horse"],
    ]);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0] ?? "")
      .join("; ");

    const response = await app.post("/wanted/search", [["ids", `item:${String(film)}`]], {
      cookie,
    });

    expect(response.status).toBe(403);
  });
});
