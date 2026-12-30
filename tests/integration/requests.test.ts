import { afterEach, describe, expect, test } from "bun:test";
import { removeMember } from "../../src/core/auth/members";
import { createVersionsRepository } from "../../src/core/library/versions";
import { bookSources, TITLE } from "../fixtures/book-sources";
import { flashOf } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";
import { ARTIST_ID, fakeMusicBrainz, releaseGroup } from "../fixtures/music";
import { bootRequests, countOfRequests, setNumber, tmdb } from "../fixtures/requests";
import type { RequestsApp } from "../fixtures/requests";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(options: AppOptions = {}): Promise<RequestsApp> {
  const started = await bootRequests(options);
  apps.push(started.app);
  return started;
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

  test("shows its small picture in the search and on both lists", async () => {
    const { app, sam } = await boot();
    const picture = 'src="/posters/w92/alien11.jpg"';
    const results = await sam.read(SEARCH);
    expect(results.split(picture)).toHaveLength(2);
    // A title without one keeps an empty frame, so the names stay in line.
    expect(results.split('<span class="thumb"></span>')).toHaveLength(3);

    await sam.ask("movies", "11");
    expect(await sam.read("/requests")).toContain(picture);
    const forAdmin = await app.get("/requests");
    expect(forAdmin.html).toContain(picture);
    const adding = await app.get("/movies/add?query=alien");
    expect(adding.html).toContain(picture);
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

  test("a further version that is still looked for does not take it back", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "11");
    const id = app.addMovie("Alien");
    setNumber(app, id, "11");
    createVersionsRepository(app.db).add({ itemId: id, name: "4K", qualityProfileId: null });
    expect(await sam.read("/requests")).toContain("being looked for");

    app.addFile(id, "alien.mkv");
    expect(await sam.read("/requests")).toContain(">ready</span>");
    expect(await sam.ask("movies", "11")).toContain("It is in the library already.");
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
    expect(await sam.withdraw(id)).toContain("The request is off your list.");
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
