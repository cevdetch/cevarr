/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createScanService } from "../../src/core/library/scan";
import { createLogger } from "../../src/core/logging";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { createWanted } from "../../src/core/releases/wanted";
import { createTvService } from "../../src/modules/tv/service";
import { breadcrumbs } from "../fixtures/breadcrumbs";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const apps: LibraryApp[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Booted extends LibraryApp {
  readonly show: number;
  readonly season: number;
  readonly specials: number;
  readonly pilot: number;
  readonly second: number;
  readonly special: number;
  readonly file: number;
  readonly link: string;
  readonly linked: (fileId?: number) => number[];
  readonly byHand: (fileId?: number) => boolean;
  /** Saves the page with its button for a file that holds no episode. */
  readonly holdsNone: (to?: string) => Promise<Response>;
  readonly save: (episodes: readonly number[], to?: string) => Promise<Response>;
}

/** A series with two episodes and a special, and one file that names none of them. */
async function boot(options: AppOptions = {}): Promise<Booted> {
  const app = await bootLibraryApp(options);
  apps.push(app);
  const show = app.addSeries("Harbour");
  const season = app.addSeason(show, 1);
  const specials = app.addSeason(show, 0);
  const pilot = app.addEpisode(
    { seriesId: show, seasonId: season, number: 1 },
    { title: "The Lighthouse", airDate: "2020-03-01", absolute: 1 },
  );
  const second = app.addEpisode(
    { seriesId: show, seasonId: season, number: 2 },
    { title: "Low Tide", airDate: "2020-03-08", absolute: 2 },
  );
  const special = app.addEpisode(
    { seriesId: show, seasonId: specials, number: 1 },
    { title: "Behind the Scenes", airDate: null },
  );
  const file = app.addFile(show, "extras.mkv");
  const link = `/tv/${String(show)}/files/${String(file)}/episodes`;
  const linked = (fileId = file): number[] =>
    app.db
      .query<{ id: number }, [number]>(
        "SELECT episode_id AS id FROM episode_files WHERE media_file_id = ? ORDER BY episode_id",
      )
      .all(fileId)
      .map((row) => row.id);
  const byHand = (fileId = file): boolean =>
    app.db
      .query<{ flag: number }, [number]>("SELECT episodes_by_hand AS flag FROM media_files WHERE id = ?")
      .get(fileId)?.flag === 1;
  const holdsNone = async (to = link): Promise<Response> => {
    const response = await app.post(to, [["none", "1"]]);
    return response;
  };
  const save = async (episodes: readonly number[], to = link): Promise<Response> => {
    const response = await app.post(
      to,
      episodes.map((id) => ["episode", String(id)] as const),
    );
    return response;
  };
  const episodes = { pilot, second, special };
  return {
    ...app,
    ...episodes,
    show,
    season,
    specials,
    file,
    link,
    linked,
    byHand,
    holdsNone,
    save,
  };
}

function suggested(html: string): number[] {
  const group = /<fieldset[^>]*data-suggested[^>]*>(?<body>[\s\S]*?)<\/fieldset>/u.exec(html);
  return [...(group?.groups?.body ?? "").matchAll(/value="(?<id>\d+)"/gu)].map((found) => Number(found[1]));
}

describe("the trail above the link page", () => {
  test("leads from TV to the series", async () => {
    const app = await boot();

    const { html } = await app.get(app.link);

    expect(breadcrumbs(html).map(([href]) => href)).toEqual(["/tv", `/tv/${String(app.show)}`]);
    expect(breadcrumbs(html)[0]?.[1]).toBe("TV");
    expect(breadcrumbs(html)[1]?.[1]).toStartWith("Harbour");
  });
});

describe("files that name no episode on the series page", () => {
  test("lists each with path, size, quality and a way to link it", async () => {
    const app = await boot();
    const other = app.addFile(app.show, "<b>bonus</b>.mkv");

    const { html } = await app.get(`/tv/${String(app.show)}`);

    expect(html).toContain("extras.mkv");
    expect(html).toContain("&lt;b&gt;bonus&lt;/b&gt;.mkv");
    expect(html).not.toContain("<b>bonus</b>");
    expect(html).toContain("1.4 GB");
    expect(html).toContain("1080p WEB-DL");
    expect(html).toContain(`href="${app.link}"`);
    expect(html).toContain(`href="/tv/${String(app.show)}/files/${String(other)}/episodes"`);
    expect(html).toContain('aria-label="Link extras.mkv to episodes"');
  });

  test("the press message about the blocked search links to the page", async () => {
    const app = await boot();

    const response = await app.post(`/tv/${String(app.show)}/auto-search`);

    expect(flashOf(response)).toContain("extras.mkv names no known episode");
    expect(flashOf(response)).toContain(`"href":"${app.link}"`);
    expect(flashOf(response)).toContain("Link to episodes");
  });
});

describe("the link page", () => {
  test("frames the file and lets a long path wrap after its separators", async () => {
    const app = await boot();
    const file = app.addFile(app.show, "Season_01/<b>.Harbour-x.mkv");

    const { html } = await app.get(`/tv/${String(app.show)}/files/${String(file)}/episodes`);

    expect(html).toContain('<article class="card stack">');
    expect(html).toContain("Season_<wbr>01/<wbr>&lt;b&gt;.<wbr>Harbour-<wbr>x.<wbr>mkv");
  });

  test("groups episodes by season with specials last and marks those with a file", async () => {
    const app = await boot();
    app.addFile(app.show, "one.mkv", { episodes: [app.pilot] });

    const { status, html } = await app.get(app.link);

    expect(status).toBe(200);
    expect(html).toContain("extras.<wbr>mkv");
    expect(html.indexOf("Season 1</legend>")).toBeGreaterThan(0);
    expect(html.indexOf("Specials</legend>")).toBeGreaterThan(html.indexOf("Season 1</legend>"));
    expect(html.split("Has a file")).toHaveLength(2);
    expect(html).toContain(`value="${String(app.pilot)}"`);
    expect(html).not.toContain("checked");
    expect(suggested(html)).toEqual([]);
  });

  test("escapes the file name and the episode titles", async () => {
    const app = await boot();
    app.db.query("UPDATE episodes SET title = ? WHERE id = ?").run("<script>x</script>", app.pilot);
    const file = app.addFile(app.show, '"><img>.mkv');

    const { html } = await app.get(`/tv/${String(app.show)}/files/${String(file)}/episodes`);

    expect(html).not.toContain("<script>x");
    expect(html).not.toContain('"><img>');
    expect(html).toContain("&lt;script&gt;x");
  });

  test.each([
    ["Harbour.2020.03.08.1080p.mkv", "second", "the air date"],
    ["Harbour - The Lighthouse (1080p).mkv", "pilot", "the episode title"],
    ["[Group] Harbour - 02 [1080p].mkv", "second", "the absolute number"],
    ["Harbour.S01E01E09.mkv", "pilot", "an episode number that exists"],
  ] as const)("suggests from %s by %#", async (name, expected) => {
    const app = await boot();
    const file = app.addFile(app.show, name);

    const { html } = await app.get(`/tv/${String(app.show)}/files/${String(file)}/episodes`);

    expect(suggested(html)).toEqual([app[expected]]);
    // Listed once, at the top.
    expect(html.split(`name="episode" value="${String(app[expected])}"`)).toHaveLength(2);
  });

  test("reads S01E12 as an absolute number, but not S02E12", async () => {
    const app = await boot();
    app.db.query("UPDATE episodes SET absolute_number = 12 WHERE id = ?").run(app.second);
    const suggestedFor = async (name: string): Promise<unknown> => {
      const file = app.addFile(app.show, name);
      const { html } = await app.get(`/tv/${String(app.show)}/files/${String(file)}/episodes`);
      return suggested(html);
    };

    expect(await suggestedFor("Harbour.S01E12.mkv")).toEqual([app.second]);
    expect(await suggestedFor("Harbour.S02E12.mkv")).toEqual([]);
  });

  test("answers 404 for another series' file, a movie and a missing id", async () => {
    const app = await boot();
    const other = app.addSeries("Other");
    const theirs = app.addFile(other, "theirs.mkv");
    const movie = app.addMovie("Film");

    const addresses = [
      `/tv/${String(app.show)}/files/${String(theirs)}/episodes`,
      `/tv/${String(app.show)}/files/9999/episodes`,
      `/tv/${String(movie)}/files/${String(app.file)}/episodes`,
    ];
    const statuses = await Promise.all(
      addresses.map(async (address) => {
        const got = await app.get(address);
        const posted = await app.save([app.pilot], address);
        return [got.status, posted.status];
      }),
    );
    expect(statuses).toEqual(addresses.map(() => [404, 404]));
    expect(app.linked(theirs)).toEqual([]);
    expect(app.linked()).toEqual([]);
  });

  test("goes back to the series for a file that holds nothing and blocks nothing", async () => {
    const app = await boot();
    const file = app.addFile(app.show, "Harbour.S00E09.mkv");
    const address = `/tv/${String(app.show)}/files/${String(file)}/episodes`;

    const got = await app.get(address);
    expect(got.status).toBe(303);
    expect(got.response.headers.get("location")).toBe(`/tv/${String(app.show)}`);
    const posted = await app.save([app.second], address);
    expect(posted.status).toBe(303);
    expect(app.linked(file)).toEqual([]);
  });

  test("counts the episodes other file names add while a file is unplaced", async () => {
    const app = await boot();
    app.addFile(app.show, "Harbour.S01E01E02.mkv", { episodes: [app.pilot] });

    const { html } = await app.get(app.link);

    expect(html.split("Has a file")).toHaveLength(3);
    expect(html).toContain("Tick every episode this file holds. With none ticked");
  });
});

/** A booted series with one file linked to the given episodes. */
async function bootLinked(
  name = "one.mkv",
  episodes: readonly ("pilot" | "second")[] = ["pilot"],
): Promise<Booted & { readonly one: number; readonly change: string }> {
  const app = await boot();
  app.db.query("DELETE FROM media_files WHERE id = ?").run(app.file);
  const one = app.addFile(app.show, name, { episodes: episodes.map((key) => app[key]) });
  return { ...app, one, change: `/tv/${String(app.show)}/files/${String(one)}/episodes` };
}

function ticked(html: string): number[] {
  return [...html.matchAll(/value="(?<id>\d+)" checked/gu)].map((found) => Number(found[1]));
}

describe("changing the episodes of a file", () => {
  test("is offered in the file cell of each episode that has the file", async () => {
    const app = await bootLinked('<b>"one".mkv');

    const { html } = await app.get(`/tv/${String(app.show)}`);

    expect(html.split("Change episodes</a>")).toHaveLength(2);
    expect(html).toContain(`href="${app.change}"`);
    expect(html).toContain('aria-label="Change episodes for &lt;b&gt;&quot;one&quot;.mkv"');
  });

  test("shows the current episodes ticked and offers to hold none", async () => {
    const app = await bootLinked();

    const { status, html } = await app.get(app.change);

    expect(status).toBe(200);
    expect(html).toContain("Change episodes");
    expect(ticked(html)).toEqual([app.pilot]);
    expect(html).toContain("With none ticked, the file holds no episode, which is right for an extra or a trailer.");
    expect(html).toContain('name="none"');
    expect(html).toContain("This file holds no episode");
    expect(html).not.toContain("goes by the file name");
    expect(html).not.toContain("Has a file");
  });

  test("replaces what the name of a file says", async () => {
    const app = await bootLinked("Harbour.S01E02.mkv", []);
    const before = await app.get(app.change);
    expect(ticked(before.html)).toEqual([app.second]);

    const response = await app.save([app.pilot], app.change);

    expect(flashOf(response)).toContain("Changed Harbour.S01E02.mkv to S01E01.");
    expect(app.linked(app.one)).toEqual([app.pilot]);
    expect(app.byHand(app.one)).toBe(true);
    const wanted = createWanted({ db: app.db, settings: app.settings });
    expect(wanted.missing("tv")).toEqual([{ itemId: app.show, episodeId: app.second }]);
    expect(wanted.seriesFiles(app.show).episodes.has(app.second)).toBe(false);
  });

  test("sets exactly the ticked episodes, records the change, and undoes it", async () => {
    const app = await bootLinked();

    const response = await app.save([app.second, app.special], app.change);

    expect(response.status).toBe(303);
    expect(flashOf(response)).toContain("Changed one.mkv to S01E02, S00E01.");
    expect(app.linked(app.one)).toEqual([app.second, app.special]);
    const history = await app.get("/history");
    expect(history.html).toContain("Changed one.mkv from S01E01 to S01E02, S00E01");

    const undone = await app.post(undoPath(response));

    expect(flashOf(undone)).toContain("Episodes restored.");
    expect(app.linked(app.one)).toEqual([app.pilot]);
  });

  test("takes no episode, which leaves the episode missing, and undoes it", async () => {
    const app = await bootLinked();
    const wanted = createWanted({ db: app.db, settings: app.settings });
    expect(wanted.missing("tv")).toHaveLength(1);

    const response = await app.save([], app.change);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/tv/${String(app.show)}`);
    expect(flashOf(response)).toContain("one.mkv holds no episode.");
    expect(app.linked(app.one)).toEqual([]);
    expect(app.byHand(app.one)).toBe(true);
    expect(wanted.missing("tv")).toHaveLength(2);
    const history = await app.get("/history");
    expect(history.html).toContain("Changed one.mkv from S01E01 to no episode");
    const events = (): string[] => app.downloads.listHistory({ itemId: app.show }).map((row) => row.eventType);
    expect(events()).toEqual(["file_unlinked"]);

    await app.post(undoPath(response));

    expect(events()).toEqual(["undone", "file_unlinked"]);
    const after = await app.get("/history");
    expect(after.html).toContain("Undid the episode change of “one.mkv”");
    expect(after.html).toContain(`href="/tv/${String(app.show)}`);
    expect(app.linked(app.one)).toEqual([app.pilot]);
    expect(app.byHand(app.one)).toBe(false);
    expect(wanted.missing("tv")).toHaveLength(1);
  });

  test("records nothing when the ticks are unchanged", async () => {
    const app = await bootLinked();

    const response = await app.save([app.pilot], app.change);

    expect(response.status).toBe(303);
    expect(flashOf(response)).toContain("Nothing changed.");
    expect(app.byHand(app.one)).toBe(true);
    expect(app.downloads.listHistory({ itemId: app.show })).toHaveLength(0);
  });

  test("is not undone once the row belongs to another file", async () => {
    const app = await bootLinked();
    const response = await app.save([app.second], app.change);
    app.db.query("UPDATE media_files SET path = ? WHERE id = ?").run("/elsewhere.mkv", app.one);

    const undone = await app.post(undoPath(response));

    expect(undone.status).toBe(410);
    expect(await undone.text()).toContain("This is no longer the file that was linked.");
    expect(app.linked(app.one)).toEqual([app.second]);
  });

  test.each([
    ["size", "2"],
    ["imported_at", "'2021-01-01'"],
  ])("is not undone once another file has the path (%s)", async (column, value) => {
    const app = await bootLinked();
    const response = await app.save([app.second], app.change);
    app.db.query(`UPDATE media_files SET ${column} = ${value} WHERE id = ?`).run(app.one);

    const undone = await app.post(undoPath(response));

    expect(undone.status).toBe(410);
    expect(await undone.text()).toContain("This is no longer the file that was linked.");
    expect(app.linked(app.one)).toEqual([app.second]);
  });

  test("an overtaken save is not offered in Undo history", async () => {
    const app = await bootLinked();
    const first = await app.save([app.second], app.change);
    const offered = async (): Promise<string> => {
      const page = await app.get("/recently-deleted");
      return page.html;
    };
    expect(await offered()).toContain(undoPath(first));

    await app.save([app.special], app.change);

    expect(await offered()).not.toContain(undoPath(first));
  });

  test("is not undone over a later save", async () => {
    const app = await bootLinked();
    const first = await app.save([app.second], app.change);
    await app.save([app.pilot, app.second], app.change);

    const undone = await app.post(undoPath(first));

    expect(undone.status).toBe(410);
    expect(await undone.text()).toContain("The episodes of this file were changed after that save.");
    expect(app.linked(app.one)).toEqual([app.pilot, app.second]);
  });

  test("is not undone once the file is no longer set by hand", async () => {
    const app = await bootLinked();
    const response = await app.save([app.second], app.change);
    app.db.query("UPDATE media_files SET episodes_by_hand = 0 WHERE id = ?").run(app.one);

    const undone = await app.post(undoPath(response));

    expect(undone.status).toBe(410);
    expect(app.linked(app.one)).toEqual([app.second]);
  });

  test("is not undone once an episode is gone", async () => {
    const app = await bootLinked();
    const response = await app.save([app.second], app.change);
    app.db.query("DELETE FROM episodes WHERE id = ?").run(app.pilot);

    const undone = await app.post(undoPath(response));

    expect(undone.status).toBe(410);
    expect(await undone.text()).toContain("An episode of this file is no longer in the series.");
    expect(app.linked(app.one)).toEqual([app.second]);
  });
});

describe("saving the link", () => {
  test("links the ticked episodes and records it", async () => {
    const app = await boot();

    const response = await app.save([app.pilot, app.second]);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/tv/${String(app.show)}?season=${String(app.season)}#episode-${String(app.pilot)}`,
    );
    expect(flashOf(response)).toContain("Linked extras.mkv to S01E01, S01E02.");
    expect(app.linked()).toEqual([app.pilot, app.second]);
    const history = await app.get("/history");
    expect(history.html).toContain("File linked");
    expect(history.html).toContain("extras.mkv");
    expect(history.html).toContain("S01E01, S01E02");
  });

  test("keeps the other file of an episode that had one", async () => {
    const app = await boot();
    const first = app.addFile(app.show, "one.mkv", { episodes: [app.pilot] });

    await app.save([app.pilot]);

    expect(app.linked(first)).toEqual([app.pilot]);
    expect(app.linked()).toEqual([app.pilot]);
    const page = await app.get(`/tv/${String(app.show)}`);
    expect(page.status).toBe(200);
  });

  test("leaves the file on disk as it was", async () => {
    const app = await boot();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-link-"));
    roots.push(root);
    const onDisk = path.join(root, "extras.mkv");
    writeFileSync(onDisk, "video");
    app.db.query("UPDATE media_files SET path = ? WHERE id = ?").run(onDisk, app.file);

    await app.save([app.pilot]);

    expect(existsSync(onDisk)).toBe(true);
  });

  test("wanted, status and the series page follow at once", async () => {
    const app = await boot();
    const wanted = createWanted({ db: app.db, settings: app.settings });
    // A file that cannot be placed keeps every episode from being called missing.
    expect(wanted.missing("tv")).toEqual([]);

    await app.save([app.pilot]);

    expect(wanted.missing("tv")).toEqual([{ itemId: app.show, episodeId: app.second }]);
    expect(wanted.seriesFiles(app.show).episodes.get(app.pilot)).toEqual([app.file]);
    const { html } = await app.get(`/tv/${String(app.show)}`);
    expect(html).not.toContain("to episodes");
    expect(html).not.toContain("Cevarr cannot tell which episodes");
  });

  test("refuses another series' episode, linking nothing", async () => {
    const app = await boot();
    const other = app.addSeries("Other");
    const theirs = app.addEpisode({
      seriesId: other,
      seasonId: app.addSeason(other, 1),
      number: 1,
    });

    const foreign = await app.save([app.pilot, theirs]);
    expect(foreign.status).toBe(400);
    expect(await foreign.text()).toContain("Pick episodes of this series.");
    expect(app.linked()).toEqual([]);
    expect(app.downloads.listHistory({ itemId: app.show })).toHaveLength(0);
  });

  test("undo removes the links it added and nothing else", async () => {
    const app = await boot();
    const first = app.addFile(app.show, "one.mkv", { episodes: [app.pilot] });
    const response = await app.save([app.pilot, app.second]);

    const undone = await app.post(undoPath(response));

    expect(undone.status).toBe(303);
    expect(undone.headers.get("location")).toBe(`/tv/${String(app.show)}`);
    expect(flashOf(undone)).toContain("Link removed.");
    expect(app.linked()).toEqual([]);
    expect(app.linked(first)).toEqual([app.pilot]);
  });

  test("needs the CSRF token", async () => {
    const app = await boot({ auth: true });
    const login = await app.post("/login", [
      ["username", "admin"],
      ["password", "correct-horse"],
    ]);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0] ?? "")
      .join("; ");
    const form = [["episode", String(app.pilot)]] as const;

    const refused = await app.post(app.link, form, { cookie });
    expect(refused.status).toBe(403);
    expect(app.linked()).toEqual([]);

    const page = await app.get(app.link, { cookie });
    const token = /name="csrf_token" value="(?<token>[^"]+)"/u.exec(page.html)?.groups?.token ?? "";
    const accepted = await app.post(app.link, [...form, ["csrf_token", token]], { cookie });
    expect(accepted.status).toBe(303);
    expect(app.linked()).toEqual([app.pilot]);
  });
});

function missing(app: Booted): (number | null)[] {
  return createWanted({ db: app.db, settings: app.settings })
    .missing("tv")
    .map((target) => target.episodeId);
}

describe("episodes set by hand", () => {
  test("unticking an episode the name adds is a change", async () => {
    const app = await bootLinked("Harbour.S01E01E02.mkv", ["pilot", "second"]);

    const response = await app.save([app.pilot], app.change);

    expect(flashOf(response)).toContain("Changed Harbour.S01E01E02.mkv to S01E01.");
    expect(app.linked(app.one)).toEqual([app.pilot]);
    expect(missing(app)).toEqual([app.second]);
    const page = await app.get(app.change);
    expect(ticked(page.html)).toEqual([app.pilot]);
  });

  test("ticking one of two named episodes leaves the other missing", async () => {
    const app = await bootLinked("Harbour.S01E01E02.mkv", []);

    await app.save([app.pilot], app.change);

    expect(missing(app)).toEqual([app.second]);
  });

  test("moving a file to another episode leaves those it named missing", async () => {
    const app = await bootLinked("Harbour.S01E01E02.mkv", ["pilot", "second"]);

    await app.save([app.special], app.change);

    expect(missing(app)).toEqual([app.pilot, app.second]);
  });

  test("a file that holds none no longer blocks and is listed quietly", async () => {
    const app = await boot();
    expect(missing(app)).toEqual([]);

    const response = await app.holdsNone();

    expect(response.status).toBe(303);
    expect(flashOf(response)).toContain("extras.mkv holds no episode.");
    expect(app.byHand()).toBe(true);
    expect(missing(app)).toEqual([app.pilot, app.second]);
    const { html } = await app.get(`/tv/${String(app.show)}`);
    expect(html).toContain("Holds no episode");
    expect(html).toContain("extras.mkv");
    expect(html).toContain(`href="${app.link}"`);
    expect(html).toContain('aria-label="Change episodes for extras.mkv"');
    expect(html).not.toContain("Cevarr cannot tell which episodes");
    const history = await app.get("/history");
    expect(history.html).toContain("extras.mkv holds no episode");
    const page = await app.get(app.link);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Change episodes");

    await app.post(undoPath(response));

    expect(app.byHand()).toBe(false);
    expect(missing(app)).toEqual([]);
  });

  test("the button for none is refused while an episode is ticked, and keeps the ticks", async () => {
    const app = await boot();

    const response = await app.post(app.link, [
      ["episode", String(app.pilot)],
      ["episode", String(app.second)],
      ["none", "1"],
    ]);

    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('<p class="form__error" role="alert">');
    expect(html).toContain("Untick every episode first");
    expect(ticked(html)).toEqual([app.pilot, app.second]);
    expect(app.linked()).toEqual([]);
    expect(app.byHand()).toBe(false);
  });

  test("the reason the button for none is off is on the page, for the script to show", async () => {
    const app = await boot();

    const { html } = await app.get(app.link);

    expect(html).toContain("data-link-none");
    expect(html).toMatch(/id="link-none-hint"[^>]*hidden/u);
  });

  test("a series with only such a file has nothing on disk", async () => {
    const app = await boot();
    await app.holdsNone();
    app.db.query("UPDATE items SET monitor = 0 WHERE id = ?").run(app.show);
    const wanted = createWanted({ db: app.db, settings: app.settings });

    expect(wanted.statuses([app.show]).get(app.show)).toBe("missing");
  });

  test("a file the name places stays reachable once set to none", async () => {
    const app = await bootLinked("Harbour.S01E02.mkv", []);

    await app.save([], app.change);
    const page = await app.get(app.change);

    expect(page.status).toBe(200);
    expect(ticked(page.html)).toEqual([]);
    expect(missing(app)).toEqual([app.pilot, app.second]);
  });

  test("is carried by a removal and its undo", async () => {
    const app = await boot();
    await app.holdsNone();

    const removed = await app.post(`/tv/${String(app.show)}/delete`);
    expect(app.library.findItemById(app.show)).toBeNull();
    await app.post(undoPath(removed));

    expect(app.byHand()).toBe(true);
  });
});

async function unused(): Promise<never> {
  await Promise.resolve();
  throw new Error("not used");
}

/** A provider that knows the one series, with its episodes renamed. */
function provider(): MetadataProvider {
  return {
    searchMovies: unused,
    getMovie: unused,
    searchSeries: async () => {
      await Promise.resolve();
      return [
        {
          id: "item-1",
          name: "Harbour",
          firstAirDate: "2020-03-01",
          overview: "",
          posterPath: null,
        },
      ] as never;
    },
    getSeries: async () => {
      await Promise.resolve();
      return {
        id: "item-1",
        name: "Harbour",
        overview: "",
        posterPath: null,
        firstAirDate: "2020-03-01",
        originalLanguage: null,
        titles: [],
        seasons: [{ seasonNumber: 1, title: "Season 1", overview: "", posterPath: null }],
      } as never;
    },
    getSeasonEpisodes: async () => {
      await Promise.resolve();
      return [1, 2].map((episodeNumber) => ({
        episodeNumber,
        title: `Renamed ${String(episodeNumber)}`,
        airDate: "2020-03-01",
        overview: "",
        stillPath: null,
      })) as never;
    },
  } as unknown as MetadataProvider;
}

describe("a link made by hand", () => {
  test("survives a metadata refresh", async () => {
    const app = await boot();
    await app.save([app.pilot]);

    const service = createTvService({ ...app, metadata: provider(), tvdb: undefined } as never);
    await service.refreshSeriesMetadata(app.show);

    expect(app.byHand()).toBe(true);

    expect(app.library.findEpisodesBySeries(app.show).some((e) => e.title === "Renamed 1")).toBe(true);
    expect(app.linked()).toEqual([app.pilot]);
  });

  test("survives a library scan", async () => {
    const app = await boot();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-link-scan-"));
    roots.push(root);
    const folder = path.join(root, "Harbour (2020)");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "extras.mkv"), "video");
    writeFileSync(path.join(folder, "Harbour.S01E02.mkv"), "video");
    const rootFolder = app.library.addRootFolder("tv", root);
    app.db.query("UPDATE media_files SET path = ? WHERE id = ?").run(path.join(folder, "extras.mkv"), app.file);
    await app.save([app.pilot]);

    const scan = createScanService({
      db: app.db,
      library: app.library,
      metadata: provider(),
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });
    const session = scan.startScan({ rootFolderId: rootFolder.id, module: "tv" });
    await scan.executeScan(session);
    const results = scan.listResults(session);
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      scan.confirmResult({
        resultId: result.id,
        matchedProviderId: result.matchedProviderId,
        matchedTitle: result.matchedTitle,
        matchedYear: result.matchedYear,
        matchedType: "series",
      });
    }

    expect(app.linked()).toContain(app.pilot);
  });
});

/** Scans a folder of these files as the series and confirms every result. */
async function scanFolder(app: Booted, names: readonly string[], rows: readonly number[] = []): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-link-scan-"));
  roots.push(root);
  const folder = path.join(root, "Harbour (2020)");
  mkdirSync(folder);
  for (const [index, name] of names.entries()) {
    const onDisk = path.join(folder, name);
    writeFileSync(onDisk, "video");
    const row = rows[index];
    if (row !== undefined) {
      app.db.query("UPDATE media_files SET path = ? WHERE id = ?").run(onDisk, row);
    }
  }
  const rootFolder = app.library.addRootFolder("tv", root);
  const scan = createScanService({
    db: app.db,
    library: app.library,
    metadata: provider(),
    logger: createLogger({ level: "error", sink: discardLogLine }),
  });
  const session = scan.startScan({ rootFolderId: rootFolder.id, module: "tv" });
  await scan.executeScan(session);
  for (const result of scan.listResults(session)) {
    scan.confirmResult({
      resultId: result.id,
      matchedProviderId: result.matchedProviderId,
      matchedTitle: result.matchedTitle,
      matchedYear: result.matchedYear,
      matchedType: "series",
    });
  }
}

describe("a scan", () => {
  test("adds nothing from the name of a file set by hand", async () => {
    const app = await boot();
    const names = ["Harbour.S03E01.mkv", "Harbour.S01E02.mkv"];
    const ids = names.map((name) => app.addFile(app.show, name));
    await Promise.all(
      ids.map(async (id) => {
        await app.holdsNone(`/tv/${String(app.show)}/files/${String(id)}/episodes`);
      }),
    );
    await scanFolder(app, names, ids);

    expect(app.library.findSeasonsBySeries(app.show).map((season) => season.seasonNumber)).toEqual([0, 1]);
    for (const id of ids) {
      expect(app.byHand(id)).toBe(true);
      expect(app.linked(id)).toEqual([]);
    }
  });

  test("reads S00E00 as no episode", async () => {
    const app = await boot();

    await scanFolder(app, ["Harbour.S00E00.mkv"]);

    expect(app.library.findEpisodesBySeries(app.show)).toHaveLength(3);
  });
});
