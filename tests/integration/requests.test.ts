/* eslint-disable eslint/require-await -- the stubbed source answers at once */
import { afterEach, describe, expect, test } from "bun:test";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers, removeMember } from "../../src/core/auth/members";
import type { MetadataProvider, MovieSearchResult } from "../../src/core/metadata/types";
import { bookSources, TITLE } from "../fixtures/book-sources";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";
import { ARTIST_ID, fakeMusicBrainz, releaseGroup } from "../fixtures/music";

const auth = createAuthService();
const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

const MOVIES = new Map([
  ["11", "Alien <1>"],
  ["12", "Alien Two"],
  ["13", "Alien Three"],
]);

function unasked(): never {
  throw new Error("not asked");
}

function movie(id: string): MovieSearchResult {
  return { id, title: MOVIES.get(id) ?? unasked(), year: 1979, overview: "In space <no one> hears", posterPath: null };
}

/** TMDB with three movies, and a series that has the number of the first. */
function tmdb(isDown = (): boolean => false): MetadataProvider {
  const show = { id: "11", name: "Alien Show", firstAirDate: "2025-08-12", overview: "", posterPath: null };
  return {
    searchMovies: async () => (isDown() ? unasked() : [...MOVIES.keys()].map((id) => movie(id))),
    getMovie: async (id) => ({
      ...movie(id),
      runtime: 100,
      releaseDate: null,
      studio: "",
      certification: "",
      originalLanguage: "en",
      titles: [],
    }),
    searchSeries: async () => [show],
    getSeries: async () => ({ ...show, originalLanguage: "en", titles: [], seasons: [] }),
    getSeasonEpisodes: async () => unasked(),
    getMovieExternalIds: async () => unasked(),
    getSeriesExternalIds: async () => unasked(),
    findById: async () => unasked(),
  };
}

interface Visitor {
  readonly id: string;
  readonly read: (path: string) => Promise<string>;
  /** Asks for a title and returns the message that follows. */
  readonly ask: (library: string, providerId: string) => Promise<string>;
  readonly withdraw: (id: number) => Promise<string>;
}

/** The app with two members, Sam and Kim. */
async function boot(options: AppOptions = {}): Promise<{ app: LibraryApp; sam: Visitor; kim: Visitor }> {
  const app = await bootLibraryApp({ metadata: tmdb(), ...options });
  apps.push(app);
  await auth.createAdmin(app.db, "admin", "correct-horse");
  await addMember(app.db, "kim", "first-secret");
  await addMember(app.db, "sam", "first-secret");
  const visitors = listMembers(app.db).map(({ id }): Visitor => {
    const headers = { cookie: `cevarr_session=${auth.createSession(app.db, id).sessionId}` };
    const send = async (path: string, form: readonly (readonly [string, string])[]): Promise<string> => {
      const response = await app.post(path, form, headers);
      expect(response.headers.get("location")).toBe("/requests");
      return flashOf(response);
    };
    return {
      id,
      read: async (path) => {
        const { status, html } = await app.get(path, headers);
        expect(status).toBe(200);
        return html;
      },
      ask: async (library, providerId) => {
        const message = await send("/requests", [
          ["library", library],
          ["providerId", providerId],
        ]);
        return message;
      },
      withdraw: async (requestId) => {
        const message = await send("/requests/withdraw", [["id", String(requestId)]]);
        return message;
      },
    };
  });
  const [kim, sam] = visitors;
  if (kim === undefined || sam === undefined) {
    throw new Error("no members");
  }
  return { app, sam, kim };
}

function countOfRequests(app: LibraryApp): number {
  return app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM requests").get()?.n ?? -1;
}

function setNumber(app: LibraryApp, itemId: number, providerId: string): void {
  app.db.run("UPDATE items SET provider_id = ? WHERE id = ?", [providerId, itemId]);
}

const SEARCH = "/requests/search?library=movies&query=alien";

describe("asking for a title", () => {
  test("puts it on the member's list, waiting for the admin", async () => {
    const { sam } = await boot();
    expect(await sam.read(SEARCH)).toContain("Ask for Alien Two");

    // The name comes from the source, not from the form.
    expect(await sam.ask("movies", "11")).toContain("You asked for Alien <1>.");

    const html = await sam.read("/requests");
    expect(html).toContain("<strong>Alien &lt;1&gt;</strong>");
    expect(html).toContain("waiting for the admin");
    expect(html).toContain("Withdraw");
  });

  test("shows nobody else's requests, and takes a title once", async () => {
    const { app, sam, kim } = await boot();
    await sam.ask("movies", "11");

    expect(await kim.read("/requests")).not.toContain("Alien");
    const results = await kim.read(SEARCH);
    expect(results).toContain("already asked for");
    expect(results).not.toContain("Ask for Alien &lt;1&gt;");
    expect(results).not.toContain("sam");
    expect(await kim.ask("movies", "11")).toContain("Someone asked for it already.");
    expect(await sam.read(SEARCH)).toContain("you asked for it");
    expect(await sam.ask("movies", "11")).toContain("You asked for it already.");
    expect(countOfRequests(app)).toBe(1);
  });

  test("two requests at once make one", async () => {
    const { app, sam, kim } = await boot();
    await Promise.all([sam.ask("movies", "11"), kim.ask("movies", "11"), sam.ask("movies", "11")]);
    expect(countOfRequests(app)).toBe(1);
  });

  test("a series with the number of a movie is another title", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "11");
    expect(await sam.ask("tv", "11")).toContain("You asked for Alien Show.");
    expect(countOfRequests(app)).toBe(2);
  });

  test("a series in the anime library is not asked for again for TV", async () => {
    const { app, sam } = await boot({ modules: ["tv", "anime"] });
    const id = app.addSeries("Alien Show");
    app.db.run("UPDATE items SET module = 'anime' WHERE id = ?", [id]);
    setNumber(app, id, "11");
    app.addFile(id, "S01E01.mkv");
    expect(await sam.ask("tv", "11")).toContain("already");
    expect(countOfRequests(app)).toBe(0);
  });

  test.each([
    ["movies", "../tv/11", "That title was not found."],
    ["movies", "", "That title was not found."],
    ["movies", "99", "could not be looked up"],
    ["anime", "11", "cannot be asked for"],
    ["__proto__", "11", "cannot be asked for"],
  ])("refuses %s %s", async (library, providerId, message) => {
    const { app, sam } = await boot();
    expect(await sam.ask(library, providerId)).toContain(message);
    expect(countOfRequests(app)).toBe(0);
  });

  test("says so when the source does not answer", async () => {
    const { sam } = await boot({ metadata: tmdb(() => true) });
    expect(await sam.read(SEARCH)).toContain("does not work at the moment");
  });
});

describe("what is in the library", () => {
  test("is shown as such and not asked for", async () => {
    const { app, sam } = await boot();
    const id = app.addMovie("Alien");
    setNumber(app, id, "11");
    app.addFile(id, "alien.mkv");

    expect(await sam.read(SEARCH)).toContain("in the library");
    expect(await sam.ask("movies", "11")).toContain("It is in the library already.");
    expect(countOfRequests(app)).toBe(0);
  });

  test("can be asked for while nothing brings it in", async () => {
    const { app, sam } = await boot();
    setNumber(app, app.addMovie("Alien", undefined, false), "11");
    expect(await sam.ask("movies", "11")).toContain("You asked for");
    expect(await sam.read("/requests")).toContain("waiting for the admin");
  });

  test("moves the request along", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "11");
    const id = app.addMovie("Alien");
    setNumber(app, id, "11");

    const looking = await sam.read("/requests");
    expect(looking).toContain("being looked for");
    expect(looking).not.toContain("Withdraw");

    app.addFile(id, "alien.mkv");
    expect(await sam.read("/requests")).toContain(">ready</span>");
  });
});

describe("the limit of open requests", () => {
  test("counts only those that wait", async () => {
    const { app, sam, kim } = await boot();
    await app.post("/settings/members/requests", [["openRequests", "1"]]);
    await sam.ask("movies", "11");

    expect(await sam.ask("movies", "12")).toContain("No more than 1");
    expect(await kim.ask("movies", "12")).toContain("You asked for");

    setNumber(app, app.addMovie("Alien"), "11");
    expect(await sam.ask("movies", "13")).toContain("You asked for");
  });

  test.each(["0", "101", "2.5", "", "x"])("does not take %s", async (limit) => {
    const { app } = await boot();
    const response = await app.post("/settings/members/requests", [["openRequests", limit]]);
    expect(flashOf(response)).toContain("The limit is unchanged.");
    const page = await app.get("/settings?section=members");
    expect(page.html).toContain('value="10"');
  });
});

describe("withdrawing", () => {
  test("works for an own request that waits, and no other", async () => {
    const { app, sam, kim } = await boot();
    await sam.ask("movies", "11");
    const { id } = app.db.query<{ id: number }, []>("SELECT id FROM requests").get() ?? { id: 0 };

    expect(await kim.withdraw(id)).toContain("can no longer be withdrawn");
    expect(countOfRequests(app)).toBe(1);
    expect(await sam.withdraw(id)).toContain("The request is withdrawn.");
    expect(countOfRequests(app)).toBe(0);
  });

  test("a removed member leaves no requests", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "11");
    removeMember(app.db, sam.id);
    expect(countOfRequests(app)).toBe(0);
  });
});

describe("the other libraries", () => {
  test("music is asked for by album, found by title or by artist", async () => {
    const violator = "1a2b3c4d-0000-4000-8000-000000000001";
    const groups = [
      releaseGroup(violator, "Violator"),
      releaseGroup("ep", "Dreaming of Me", { primaryType: "EP", firstReleaseDate: "2024-01-01" }),
      releaseGroup("live", "Live One", { secondaryTypes: ["Live"], firstReleaseDate: "2025-01-01" }),
      releaseGroup("newer", "Ultra", { firstReleaseDate: "1997-04-14" }),
    ];
    const { sam } = await boot({ musicbrainz: fakeMusicBrainz({ groups: () => groups, editions: [] }) });

    const byArtist = await sam.read("/requests/search?library=music&query=depeche%20mode");
    expect([...byArtist.matchAll(/Ask for (?<title>[A-Z][\w ]+)/gu)].map(({ groups: found }) => found?.title)).toEqual([
      "Ultra",
      "Violator",
      "Dreaming of Me",
      "Live One",
    ]);
    const byTitle = await sam.read("/requests/search?library=music&query=violator");
    expect(byTitle).toContain("Ask for Violator");
    expect(await sam.ask("music", violator)).toContain("You asked for Violator.");
    expect(await sam.ask("music", ARTIST_ID.slice(1))).toContain("was not found");
    expect(await sam.read("/requests")).toContain("Depeche Mode · 1990");
  });

  test("the formats of a book are asked for apart", async () => {
    const { app, sam } = await boot({ modules: ["books"], bookSources: bookSources() });

    expect(await sam.read("/requests/search?library=ebooks&query=hail")).toContain(`Ask for ${TITLE}`);
    expect(await sam.ask("ebooks", "OL1W")).toContain("You asked for");
    expect(await sam.ask("audiobooks", "OL1W")).toContain("You asked for");
    expect(await sam.ask("audiobooks", "OL9W")).toContain("was not found");
    expect(countOfRequests(app)).toBe(2);
  });
});

describe("libraries that are off", () => {
  test("are not offered, and without any there is no search", async () => {
    const one = await boot({ modules: ["movies"] });
    const html = await one.sam.read("/requests");
    expect(html).toContain('name="library" value="movies"');
    expect(html).not.toContain("<select");

    const none = await boot({ modules: [] });
    expect(await none.sam.read("/requests")).not.toContain("Ask for something");
  });

  test("take their requests off the list", async () => {
    const { app, sam } = await boot({ modules: ["movies"] });
    app.insert("requests", {
      user_id: sam.id,
      library: "tv",
      type: "series",
      provider_id: "5",
      title: "Old Show",
      created_at: "2026-01-01",
    });
    expect(await sam.read("/requests")).not.toContain("Old Show");
  });
});

test("the admin has no requests page", async () => {
  const { app } = await boot();
  const response = await app.get("/requests");
  expect(response.response.headers.get("location")).toBe("/");
});
