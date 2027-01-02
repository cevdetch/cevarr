import { afterEach, describe, expect, test } from "bun:test";
import { listMembers, removeMember } from "../../src/core/auth/members";
import type { LibraryItemType } from "../../src/core/libraries";
import { bookSources } from "../fixtures/book-sources";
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

type Pick = readonly (readonly [string, string])[];

interface Admin extends RequestsApp {
  /** Decides on the newest request and returns the message that follows. */
  readonly approve: (picked?: Pick) => Promise<string>;
  readonly refuse: (reason: string) => Promise<string>;
  readonly list: () => Promise<string>;
}

/** With a root folder for each library named. */
async function boot(options: AppOptions = {}, folders: readonly string[] = ["movies", "tv"]): Promise<Admin> {
  const started = await bootRequests(options);
  const { app } = started;
  apps.push(app);
  for (const module of folders) {
    app.library.addRootFolder(module, `/media/${module}`);
  }
  const decide = async (decision: string, form: Pick): Promise<string> => {
    const newest = app.db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM requests").get();
    const response = await app.post(`/requests/${String(newest?.id)}/${decision}`, form);
    return flashOf(response);
  };
  return {
    ...started,
    approve: async (picked = []) => {
      const message = await decide("approve", picked);
      return message;
    },
    refuse: async (reason) => {
      const message = await decide("refuse", [["reason", reason]]);
      return message;
    },
    list: async () => {
      const { html } = await app.get("/requests");
      return html;
    },
  };
}

function itemOf(
  app: LibraryApp,
  key: { readonly provider: string; readonly providerId: string; readonly type: LibraryItemType },
): NonNullable<ReturnType<LibraryApp["library"]["findItemByProvider"]>> {
  const item = app.library.findItemByProvider(key.provider, key.providerId, key.type);
  if (item === null) {
    throw new Error("not in the library");
  }
  return item;
}

async function approveAll(app: LibraryApp, id: string): Promise<void> {
  await app.post(`/settings/members/${id}/auto-approve`, [["autoApprove", "true"]]);
}

describe("the admin's list", () => {
  test("shows who asks for what, and how many wait", async () => {
    const { app, sam, kim, list } = await boot();
    expect(await list()).toContain("No request is waiting");
    await sam.ask("movies", "11");
    await kim.ask("tv", "11");

    const html = await list();
    expect(html).toContain("<strong>Alien &lt;1&gt;</strong>");
    expect(html).toContain("sam");
    expect(html).toContain("kim");
    const dashboard = await app.get("/");
    expect(dashboard.html).toMatch(/nav__count">\s*2\s*</u);
  });

  test("is not there without members, or without libraries to ask for", async () => {
    const { app } = await boot();
    for (const { id } of listMembers(app.db)) {
      removeMember(app.db, id);
    }
    const dashboard = await app.get("/");
    expect(dashboard.html).not.toContain('href="/requests"');
    const { response } = await app.get("/requests");
    expect(response.headers.get("location")).toBe("/");

    const none = await boot({ modules: [] });
    const other = await none.app.get("/");
    expect(other.html).not.toContain('href="/requests"');
  });

  test("offers a choice only where there is one", async () => {
    const { app, sam, list } = await boot();
    await sam.ask("movies", "11");
    expect(await list()).not.toContain('name="rootFolderId"');
    app.library.addRootFolder("movies", "/media/more");
    expect(await list()).toContain('name="rootFolderId"');
  });
});

describe("approving", () => {
  test("adds a movie to the folder and with the profile picked", async () => {
    const { app, sam, approve, list } = await boot();
    const folder = app.library.addRootFolder("movies", "/media/other");
    const profile = app.releases.listQualityProfilesByMediaType("movies").at(-1);
    await sam.ask("movies", "11");

    const message = await approve([
      ["rootFolderId", String(folder.id)],
      ["qualityProfileId", String(profile?.id)],
    ]);
    expect(message).toContain("Alien <1> is approved.");
    const item = itemOf(app, { provider: "tmdb", providerId: "11", type: "movie" });
    expect(item).toMatchObject({ module: "movies", monitor: true, rootFolderId: folder.id });
    expect(app.releases.findItemQualityProfile(item.id)?.id).toBe(profile?.id);
    expect(await sam.read("/requests")).toContain("being looked for");
    expect(await list()).toContain("No request is waiting");
  });

  test("falls back to a folder of the library when another one is sent", async () => {
    const { app, sam, approve } = await boot();
    const [own] = app.library.findRootFolders("movies");
    const [foreign] = app.library.findRootFolders("tv");
    await sam.ask("movies", "11");
    await approve([["rootFolderId", String(foreign?.id)]]);
    expect(itemOf(app, { provider: "tmdb", providerId: "11", type: "movie" }).rootFolderId).toBe(own?.id ?? 0);
  });

  test("adds a series with its seasons, leaving specials unmonitored", async () => {
    const { app, sam, approve } = await boot();
    await sam.ask("tv", "11");
    expect(await approve()).toContain("Alien Show is approved.");
    const seriesId = itemOf(app, { provider: "tmdb", providerId: "11", type: "series" }).id;
    const seasons = app.library.findSeasonsBySeries(seriesId);
    expect(seasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);
    const specialsSeason = seasons.find(({ seasonNumber }) => seasonNumber === 0);
    expect(
      app.library
        .findEpisodesBySeries(seriesId)
        .filter(({ seasonId }) => seasonId === specialsSeason?.id)
        .map(({ monitored }) => monitored),
    ).toEqual([false]);
    expect(await sam.read("/requests")).toContain("being looked for");
  });

  test("monitors what is in the library already, and leaves its folder", async () => {
    const { app, sam, approve, list } = await boot();
    const other = app.library.addRootFolder("tv", "/media/kept");
    const id = app.addSeries("Alien Show", false);
    setNumber(app, id, "11");
    app.library.updateItemRootFolder(id, other.id);
    const seasonId = app.addSeason(id, 1);
    const episodeId = app.addEpisode({ seriesId: id, seasonId, number: 1 });
    app.library.updateSeasonMonitor(seasonId, false);
    app.library.updateEpisodeMonitor(episodeId, false);
    await sam.ask("tv", "11");

    expect(await list()).toContain("not monitored");
    const first = app.library.findRootFolders("tv").find((folder) => folder.id !== other.id);
    await approve([["rootFolderId", String(first?.id)]]);
    expect(itemOf(app, { provider: "tmdb", providerId: "11", type: "series" })).toMatchObject({
      id,
      monitor: true,
      rootFolderId: other.id,
    });
    expect(app.library.findSeasonsBySeries(id).map(({ monitored }) => monitored)).toEqual([true]);
    expect(app.library.findEpisodesBySeries(id).map(({ monitored }) => monitored)).toEqual([true]);
  });

  test("preserves individual monitored episodes when approving a request for an unmonitored series", async () => {
    const { app, sam, approve } = await boot();
    const id = app.addSeries("Alien Show", false);
    setNumber(app, id, "11");
    const seasonId = app.addSeason(id, 1);
    const ep1 = app.addEpisode({ seriesId: id, seasonId, number: 1 });
    const ep2 = app.addEpisode({ seriesId: id, seasonId, number: 2 });
    app.library.updateSeasonMonitor(seasonId, false);
    app.library.updateEpisodeMonitor(ep1, true);
    app.library.updateEpisodeMonitor(ep2, false);
    await sam.ask("tv", "11");

    await approve();

    expect(itemOf(app, { provider: "tmdb", providerId: "11", type: "series" }).monitor).toBe(true);
    expect(app.library.findSeasonsBySeries(id).map(({ monitored }) => monitored)).toEqual([false]);
    expect(app.library.findEpisodesBySeries(id).map(({ id: episodeId, monitored }) => [episodeId, monitored])).toEqual([
      [ep1, true],
      [ep2, false],
    ]);
  });

  test("allows movie and series requests with the same TMDB number without duplicating a series", async () => {
    const { app, sam, approve, list } = await boot({ modules: ["movies", "tv", "anime"] }, ["movies", "tv", "anime"]);
    await sam.ask("movies", "11");
    await approve();
    await sam.ask("tv", "11");
    expect(await approve()).toContain("Alien Show is approved.");

    expect(app.library.findItemByProvider("tmdb", "11", "movie")).toMatchObject({ module: "movies" });
    expect(app.library.findItemByProvider("tmdb", "11", "series")).toMatchObject({ module: "tv" });
    await sam.ask("anime", "11");
    expect(await list()).toContain("No request is waiting");
    expect(app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM series").get()?.n).toBe(1);
  });

  test("needs a root folder, and a source that answers", async () => {
    const bare = await boot({}, []);
    await bare.sam.ask("movies", "11");
    expect(await bare.list()).toContain("Add a root folder");
    expect(await bare.approve()).toContain("no root folder yet");

    let isDown = false;
    const { sam, approve, list } = await boot({ metadata: tmdb(() => isDown) });
    await sam.ask("movies", "11");
    isDown = true;
    expect(await approve()).toContain("could not be read");
    expect(await list()).toContain("Alien");
  });

  test("happens once", async () => {
    const { app, sam, approve } = await boot();
    await sam.ask("movies", "11");
    await Promise.all([approve(), approve()]);
    expect(await approve()).toContain("no longer waiting");
    expect(app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM items").get()?.n).toBe(1);
  });
});

describe("approving music and books", () => {
  const violator = "1a2b3c4d-0000-4000-8000-000000000001";

  test("adds the album with its artist, who is not followed", async () => {
    const groups = [releaseGroup(violator, "Violator"), releaseGroup("newer", "Ultra")];
    const musicbrainz = fakeMusicBrainz({ groups: () => groups, editions: [] });
    const { app, sam, approve } = await boot({ musicbrainz }, ["music"]);
    await sam.ask("music", violator);
    expect(await approve()).toContain("Violator is approved.");

    expect(itemOf(app, { provider: "musicbrainz", providerId: violator, type: "album" })).toMatchObject({
      module: "music",
      monitor: true,
    });
    expect(app.library.findItemByProvider("musicbrainz", "newer", "album")).toBeNull();
    const artist = app.db
      .query<{ follow: string }, [string]>("SELECT follow FROM artists WHERE provider_id = ?")
      .get(ARTIST_ID);
    expect(artist?.follow).toBe("none");
  });

  test("adds an album the catalogue of its artist does not list", async () => {
    const all = [releaseGroup(violator, "Violator")];
    const source = fakeMusicBrainz({ groups: () => all, editions: [] });
    const { app, sam, approve } = await boot({ musicbrainz: { ...source, listReleaseGroups: async () => [] } }, [
      "music",
    ]);
    await sam.ask("music", violator);
    await approve();
    expect(itemOf(app, { provider: "musicbrainz", providerId: violator, type: "album" }).monitor).toBe(true);
  });

  test("says when the artist keeps another folder", async () => {
    const groups = [releaseGroup(violator, "Violator"), releaseGroup("1a2b3c4d-0000-4000-8000-000000000002", "Ultra")];
    const { app, sam, approve } = await boot({ musicbrainz: fakeMusicBrainz({ groups: () => groups, editions: [] }) }, [
      "music",
    ]);
    await sam.ask("music", violator);
    await approve();
    const other = app.library.addRootFolder("music", "/media/other");
    await sam.ask("music", "1a2b3c4d-0000-4000-8000-000000000002");
    expect(await approve([["rootFolderId", String(other.id)]])).toContain("that Depeche Mode has in the library");
  });

  test("adds only the format of the book that was asked for", async () => {
    const { app, sam, approve } = await boot({ modules: ["books"], bookSources: bookSources() }, [
      "ebooks",
      "audiobooks",
    ]);
    await sam.ask("audiobooks", "OL1W");
    expect(await approve()).toContain("is approved.");
    const items = app.db.query<{ module: string; monitor: number }, []>("SELECT module, monitor FROM items").all();
    expect(items).toEqual([{ module: "audiobooks", monitor: 1 }]);
  });
});

describe("refusing", () => {
  test("tells the member why, and nobody else", async () => {
    const { sam, kim, refuse, list } = await boot();
    await sam.ask("movies", "11");
    expect(await refuse(" Too <long> ")).toContain("is refused.");

    const html = await sam.read("/requests");
    expect(html).toContain(">refused</span>");
    expect(html).toContain("Too &lt;long&gt;");
    expect(await list()).toContain("No request is waiting");
    expect(await kim.read("/requests")).not.toContain("refused");
  });

  test("lets the title be asked for again", async () => {
    const { app, sam, kim, refuse, approve } = await boot();
    await sam.ask("movies", "11");
    await refuse("");
    expect(await kim.ask("movies", "11")).toContain("You asked for");
    expect(await sam.ask("movies", "11")).toContain("Someone asked for it already.");
    await refuse("");
    expect(await sam.ask("movies", "11")).toContain("You asked for");
    // Kim's refused one, and the new one in place of Sam's.
    expect(countOfRequests(app)).toBe(2);

    await approve();
    expect(await sam.read("/requests")).not.toContain("refused");
  });

  test("frees the place it took", async () => {
    const { app, sam, refuse } = await boot();
    await app.post("/settings/members/requests", [["openRequests", "1"]]);
    await sam.ask("movies", "11");
    expect(await sam.ask("movies", "12")).toContain("No more than 1");
    await refuse("");
    expect(await sam.ask("movies", "12")).toContain("You asked for");
  });
});

test("an approved title that is no longer monitored does not wait again", async () => {
  const { app, sam, approve, list } = await boot();
  await sam.ask("movies", "11");
  await approve();
  app.library.updateItemMonitor(itemOf(app, { provider: "tmdb", providerId: "11", type: "movie" }).id, false);

  expect(await sam.read("/requests")).toContain("no longer looked for");
  expect(await list()).toContain("No request is waiting");
  expect(await sam.ask("movies", "11")).toContain("You asked for");
  expect(countOfRequests(app)).toBe(1);
});

describe("a member whose requests are approved at once", () => {
  test("gets the title added, unlike the others", async () => {
    const { app, sam, kim, list } = await boot();
    await approveAll(app, sam.id);
    expect(await sam.ask("movies", "11")).toContain("and it is approved");
    expect(itemOf(app, { provider: "tmdb", providerId: "11", type: "movie" }).monitor).toBe(true);

    await kim.ask("movies", "12");
    expect(await list()).toContain("Alien Two");
    const members = await app.get("/settings?section=members");
    expect(members.html).toContain("approved at once");
    expect(members.html).toContain("wait for you");
  });

  test("waits for the admin after all when the title cannot be added", async () => {
    const { app, sam, list } = await boot({}, []);
    await approveAll(app, sam.id);
    expect(await sam.ask("movies", "11")).not.toContain("approved");
    expect(await list()).toContain("Alien");
  });
});
