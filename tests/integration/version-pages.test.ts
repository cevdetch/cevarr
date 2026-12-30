/* eslint-disable import/max-dependencies -- the pages run over the whole app */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Release } from "../../src/core";
import { createVersionsRepository } from "../../src/core/library/versions";
import type { ItemVersion } from "../../src/core/library/versions";
import { createWanted } from "../../src/core/releases/wanted";
import { startFakeClient } from "../fixtures/download-client";
import { bootLibraryApp, flashOf, FUTURE, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const client = startFakeClient();
const opened: LibraryApp[] = [];
const directories: string[] = [];

beforeEach(() => {
  client.reset();
});

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await client.stop();
});

const HD = "Film.2020.1080p.WEB-DL.x264-GRP";
const UHD = "Film.2020.2160p.WEB-DL.x265-GRP";

function hashOf(title: string): string {
  return new Bun.CryptoHasher("sha1").update(title).digest("hex");
}

function linkOf(title: string): string {
  return `magnet:?xt=urn:btih:${hashOf(title)}`;
}

function release(title: string): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: title,
    indexer: "Only",
    category: null,
    publishDate: null,
    link: linkOf(title),
  };
}

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
async function boot() {
  const app = await bootLibraryApp({ modules: ["movies", "music"] });
  opened.push(app);
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-version-pages-"));
  directories.push(directory);
  const versions = createVersionsRepository(app.db);
  const profile = (resolution: string): number =>
    app.releases.createQualityProfile({
      name: `Only ${resolution}`,
      mediaType: "movies",
      qualities: [{ resolution, source: "WEB-DL" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    }).id;
  const [hd, uhd] = [profile("1080p"), profile("2160p")];
  const film = app.addMovie("Film");
  app.releases.setItemQualityProfile(film, hd);
  const downloadClient = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  app.indexers.add({
    name: "Only",
    url: "http://only.test",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  /** What every search finds. */
  const offer = (...titles: readonly string[]): void => {
    for (const title of titles) {
      client.torrents.set(hashOf(title), { hash: hashOf(title), name: title, state: "downloading", progress: 0 });
    }
    spyOn(app.indexers, "search").mockResolvedValue(titles.map((title) => release(title)));
  };
  const add4k = (more: Partial<Parameters<typeof versions.add>[0]> = {}): ItemVersion =>
    versions.add({ itemId: film, name: "4K", qualityProfileId: uhd, ...more });
  const addFile = (title: string, versionId: number | null = null): string => {
    const file = path.join(directory, `${title}.mkv`);
    writeFileSync(file, title);
    const id = app.addFile(film, `${title}.mkv`, { path: file });
    app.db.query("UPDATE media_files SET version_id = ? WHERE id = ?").run(versionId, id);
    return file;
  };
  const addDownload = (title: string, versionId: number | null = null): number => {
    client.torrents.set(hashOf(title), { hash: hashOf(title), name: title, state: "downloading", progress: 0 });
    return app.downloads.createDownload({
      itemId: film,
      episodeId: null,
      indexerId: null,
      downloadClientId: downloadClient.id,
      releaseTitle: title,
      clientId: hashOf(title),
      category: "",
      status: "downloading",
      size: 0,
      versionId,
    }).id;
  };
  /** Every download of the film, as version and title. */
  const queue = (): (readonly [number | null, string])[] =>
    app.downloads
      .listDownloadsByItem(film)
      .toSorted((left, right) => left.id - right.id)
      .map((download) => [download.versionId, download.releaseTitle] as const);
  const wantedFor = (): (number | null)[] =>
    createWanted({ db: app.db, settings: app.settings })
      .missing("movies")
      .map(({ versionId }) => versionId);
  return {
    ...app,
    versions,
    film,
    base: `/movies/${String(film)}`,
    hd,
    uhd,
    offer,
    add4k,
    addFile,
    addDownload,
    queue,
    wantedFor,
  };
}

type App = Awaited<ReturnType<typeof boot>>;

function namesOf(app: App): string[] {
  return app.versions.ofItems([app.film]).map(({ name }) => name);
}

describe("adding a version", () => {
  test("keeps the name, profile and words, and says that it is searched for", async () => {
    const app = await boot();
    const form = await app.get(`${app.base}/versions/new`);
    expect(form.status).toBe(200);
    expect(form.html).toContain("Add version");

    const added = await app.post(`${app.base}/versions`, [
      ["name", "  4K   HDR "],
      ["qualityProfileId", String(app.uhd)],
      ["mustHave", "HDR, Dolby  Vision, hdr,"],
      ["mustNotHave", "CAM"],
      ["monitor", "true"],
    ]);

    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe(`${app.base}#versions`);
    expect(flashOf(added)).toContain("It is searched for from now on.");
    expect(app.versions.ofItems([app.film])).toMatchObject([
      {
        name: "4K HDR",
        qualityProfileId: app.uhd,
        mustHave: ["hdr", "Dolby Vision"],
        mustNotHave: ["CAM"],
        monitor: true,
      },
    ]);
  });

  test.each([
    ["", "Enter a name"],
    ["main", "Main is the version every title has"],
    ["4k", "There is already a version"],
    ["4K?", "There is already a version"],
    ["???", "Use at least one letter or digit"],
    ["x".repeat(41), "Use at most 40 characters"],
  ])("refuses the name %p", async (name, reason) => {
    const app = await boot();
    app.add4k();

    const refused = await app.post(`${app.base}/versions`, [
      ["name", name],
      ["mustHave", "Extended"],
    ]);

    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(html).toContain(reason);
    expect(html).toContain('value="Extended"');
    expect(namesOf(app)).toEqual(["4K"]);
  });

  test("refuses a word that no name can have", async () => {
    const app = await boot();
    const refused = await app.post(`${app.base}/versions`, [
      ["name", "Cut"],
      ["mustHave", "Cut, !!"],
    ]);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("has no letter or digit to look for");
    expect(namesOf(app)).toEqual([]);
  });

  test("says when nothing is searched for", async () => {
    const app = await boot();
    app.library.updateItemMonitor(app.film, false);
    const added = await app.post(`${app.base}/versions`, [["name", "Cut"]]);
    expect(flashOf(added)).toContain("Nothing is searched for until the movie is monitored.");
  });

  test("is not there for an album or an unknown movie", async () => {
    const app = await boot();
    const album = app.addAlbum("Album");
    const pages = await Promise.all([
      app.get(`/movies/${String(album)}/versions/new`),
      app.get(`/music/${String(album)}/versions/new`),
      app.get("/movies/999/versions/new"),
    ]);
    expect(pages.map(({ status }) => status)).toEqual([404, 404, 404]);
  });
});

describe("changing a version", () => {
  test("changes its fields", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const form = await app.get(`${app.base}/versions/${String(id)}/edit`);
    expect(form.html).toContain('value="4K"');

    await app.post(`${app.base}/versions/${String(id)}/edit`, [
      ["name", "UHD"],
      ["qualityProfileId", String(app.hd)],
      ["mustHave", "Remux"],
      ["monitor", "false"],
    ]);

    expect(app.versions.byId(id)).toEqual({
      id,
      itemId: app.film,
      name: "UHD",
      qualityProfileId: app.hd,
      mustHave: ["Remux"],
      mustNotHave: [],
      monitor: false,
    });
  });

  test("asks for another name while the files cannot follow", async () => {
    const app = await boot();
    const { id } = app.add4k();
    rmSync(app.addFile("Film (2020) - 4K", id));
    const address = `${app.base}/versions/${String(id)}/edit`;
    const form = await app.get(address);
    expect(form.html).toContain("The files of this version are renamed together with it.");

    const refused = await app.post(address, [["name", "UHD"]]);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("is not on disk.");
    expect(app.versions.byId(id)?.name).toBe("4K");

    const saved = await app.post(address, [
      ["name", "4K"],
      ["mustNotHave", "CAM"],
    ]);
    expect(saved.status).toBe(303);
    expect(app.versions.byId(id)).toMatchObject({ name: "4K", mustNotHave: ["CAM"] });
  });

  test("does not reach the version of another movie", async () => {
    const app = await boot();
    const other = app.addMovie("Other");
    const { id } = app.add4k({ itemId: other });
    const addresses = ["edit", "delete", "monitor"].map((page) => `${app.base}/versions/${String(id)}/${page}`);
    const answers = await Promise.all(addresses.map(async (address) => app.post(address, [["name", "Mine"]])));
    const own = await app.get(`${app.base}/versions/main/edit`);
    expect([...answers.map(({ status }) => status), own.status]).toEqual([404, 404, 404, 404]);
    expect(app.versions.byId(id)?.name).toBe("4K");
  });

  test("pauses and resumes it alone, and undoes that", async () => {
    const app = await boot();
    const { id } = app.add4k();
    expect(app.wantedFor()).toEqual([null, id]);

    const paused = await app.post(`${app.base}/versions/${String(id)}/monitor`, [["monitor", "false"]]);
    expect(app.wantedFor()).toEqual([null]);
    const pausedPage = await app.get(app.base);
    expect(pausedPage.html).toContain("Resume the version 4K");

    const undone = await app.post(undoPath(paused));
    expect(undone.headers.get("location")).toBe(`${app.base}#versions`);
    expect(app.wantedFor()).toEqual([null, id]);
  });
});

describe("removing a version", () => {
  test("without files or downloads can be undone", async () => {
    const app = await boot();
    const { id } = app.add4k({ mustHave: ["HDR"] });
    const address = `${app.base}/versions/${String(id)}/delete`;
    const asked = await app.get(address);
    expect(asked.html).not.toContain("cannot be undone");

    const removed = await app.post(address);
    expect(namesOf(app)).toEqual([]);
    const undone = await app.post(undoPath(removed));
    expect(undone.headers.get("location")).toBe(app.base);
    expect(app.versions.byId(id)).toMatchObject({ name: "4K", mustHave: ["HDR"] });
  });

  test("cannot be undone once the name is taken or the movie is gone", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const removed = await app.post(`${app.base}/versions/${String(id)}/delete`);
    const again = app.add4k();
    const taken = await app.post(undoPath(removed));
    expect(taken.status).toBe(409);
    expect(app.versions.ofItems([app.film])).toHaveLength(1);

    const second = await app.post(`${app.base}/versions/${String(again.id)}/delete`);
    await app.post(`${app.base}/delete`);
    const orphaned = await app.post(undoPath(second));
    expect(orphaned.status).toBe(410);
  });

  test("takes its files and downloads along, and leaves those of the movie", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const own = app.addFile(HD);
    const file = app.addFile(UHD, id);
    const kept = app.addDownload(`${HD}2`);
    app.addDownload(`${UHD}2`, id);
    const address = `${app.base}/versions/${String(id)}/delete`;
    const page = await app.get(address);
    expect(page.html).toContain("It has 1 file and 1 download.");
    expect(page.html).toContain(file);

    const removed = await app.post(address, [["deleteFiles", "on"]]);

    expect(flashOf(removed)).toContain("with its files and downloads");
    expect(undoPath(removed)).toBe("");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(own)).toBe(true);
    expect(client.deletedFiles).toEqual([hashOf(`${UHD}2`)]);
    expect(app.downloads.listDownloadsByItem(app.film).map((download) => download.id)).toEqual([kept]);
    expect(app.db.query("SELECT version_id FROM media_files").all()).toEqual([{ version_id: null }]);
  });

  test("asks again when it got a file meanwhile", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const file = app.addFile(UHD, id);
    const answer = await app.post(`${app.base}/versions/${String(id)}/delete`);
    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("It has 1 file.");
    expect(existsSync(file)).toBe(true);
    expect(namesOf(app)).toEqual(["4K"]);
  });
});

describe("the movie page", () => {
  test("shows no versions for a movie with one", async () => {
    const app = await boot();
    app.addFile(HD);
    const { html } = await app.get(app.base);
    expect(html).toContain(`href="${app.base}/versions/new"`);
    expect(html).not.toContain('id="versions"');
    expect(html).not.toContain("<th>Version</th>");
  });

  test("lists each version with its state, and names the version of a file and a download", async () => {
    const app = await boot();
    const { id } = app.add4k({ mustHave: ["HDR"] });
    app.add4k({ name: "<Cut>", monitor: false });
    app.addFile(HD);
    app.addDownload(UHD, id);

    const { html } = await app.get(app.base);

    const card = /id="versions".*?<\/table>/su.exec(html)?.[0] ?? "";
    const states = [...card.matchAll(/data-badge-status="(?<state>[^"]+)"/gu)].map((match) => match.groups?.state);
    expect(states).toEqual(["available", "downloading", "paused"]);
    expect(card).toContain("Only 2160p");
    expect(card).toContain("Release name: needs HDR");
    expect(html).not.toContain("<Cut>");
    expect(html).toContain("<td>Main</td>");
    expect(html).toContain("<span>4K</span>");
  });

  test("names the versions in the library list", async () => {
    const app = await boot();
    app.add4k();
    app.addFile(HD);
    app.addFile(UHD, app.versions.ofItems([app.film])[0]?.id ?? null);
    const { html } = await app.get("/movies?view=list");
    expect(html).toContain("+ 4K");
    expect(html).toContain("1080p WEB-DL");
  });
});

describe("searching for one version", () => {
  test("by hand judges by its profile and grabs for it", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(HD, UHD);

    const page = await app.get(`${app.base}/search?version=${String(id)}&query=Film`);

    expect(page.html).toContain("Version: 4K");
    expect(page.html).toContain("Only 2160p");
    expect(page.html).toContain(`name="version" value="${String(id)}"`);
    const grabbed = await app.post("/movies/grab", [
      ["itemId", String(app.film)],
      ["version", String(id)],
      ["title", UHD],
      ["link", linkOf(UHD)],
      ["query", "Film"],
    ]);
    expect(flashOf(grabbed)).toContain("Grabbed");
    expect(grabbed.headers.get("location")).toBe(`${app.base}/search?version=${String(id)}&results=Film`);
    expect(app.queue()).toEqual([[id, UHD]]);
  });

  test("by hand compares with its own files alone", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.addFile(HD);
    app.offer(HD);

    const own = await app.get(`${app.base}/search?query=Film`);
    const version = await app.get(`${app.base}/search?version=${String(id)}&query=Film`);
    const asked = await app.post("/movies/grab/anyway", [
      ["itemId", String(app.film)],
      ["version", String(id)],
      ["title", HD],
      ["link", linkOf(HD)],
      ["query", "Film"],
    ]);

    expect(own.html).toContain("On disk: 1080p WEB-DL");
    expect(version.html).toContain("Nothing on disk yet.");
    const html = await asked.text();
    expect(html).toContain("Version: 4K");
    expect(html).not.toContain("Importing it replaces");
  });

  test("by hand needs a version of the movie", async () => {
    const app = await boot();
    const { id } = app.add4k({ itemId: app.addMovie("Other") });
    const search = await app.get(`${app.base}/search?version=${String(id)}`);
    expect(search.status).toBe(404);
    const grabbed = await app.post("/movies/grab", [
      ["itemId", String(app.film)],
      ["version", String(id)],
      ["title", UHD],
      ["link", linkOf(UHD)],
    ]);
    expect(grabbed.status).toBe(404);
    expect(app.queue()).toEqual([]);
  });

  test("at once takes what is for it and nothing else", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(HD, UHD);
    await app.post(`${app.base}/auto-search`, [["version", String(id)]]);
    expect(app.queue()).toEqual([[id, UHD]]);
    await app.post(`${app.base}/auto-search`, [["version", "main"]]);
    expect(app.queue()).toEqual([
      [id, UHD],
      [null, HD],
    ]);
  });

  test("at once takes all of them from the movie", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(HD, UHD);
    await app.post(`${app.base}/auto-search`);
    expect(app.queue()).toHaveLength(2);
    expect(new Map(app.queue())).toEqual(
      new Map([
        [null, HD],
        [id, UHD],
      ]),
    );
  });

  test("says why there is nothing to search for", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.addFile(UHD, id);
    const answer = await app.post(`${app.base}/auto-search`, [["version", String(id)]]);
    expect(flashOf(answer)).toContain("already on disk");

    const later = app.addMovie("Later", FUTURE);
    app.add4k({ itemId: later });
    const upcoming = await app.post(`/movies/${String(later)}/auto-search`);
    expect(flashOf(upcoming)).toContain(`not released until ${FUTURE}`);
  });
});

describe("versions on the wanted page", () => {
  test("have a row each, with the actions for that version", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const { html } = await app.get("/wanted");
    expect(html).toContain("Version: 4K");
    expect(html).toContain(`value="item:${String(app.film)}"`);
    expect(html).toContain(`value="item:${String(app.film)}:${String(id)}"`);
    expect(html).toContain(`${app.base}/search?version=${String(id)}&query=Film+2020&return=`);
    expect(html).toContain('name="version" value="main"');
    const filtered = await app.get("/wanted?query=4k");
    expect(filtered.html).not.toContain(`id="wanted-${String(app.film)}"`);
  });

  test("are searched for as selected", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(HD, UHD);
    await app.post("/wanted/search", [["ids", `item:${String(app.film)}:${String(id)}`]]);
    expect(app.queue()).toEqual([[id, UHD]]);
  });

  test("are unmonitored alone, and together with the movie", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const one = await app.post("/wanted/unmonitor", [["ids", `item:${String(app.film)}:${String(id)}`]]);
    expect(flashOf(one)).toContain("Unmonitored 1 wanted version.");
    expect(app.library.findItemById(app.film)?.monitor).toBe(true);
    expect(app.wantedFor()).toEqual([null]);

    await app.post(undoPath(one));
    expect(app.wantedFor()).toEqual([null, id]);
    expect(app.downloads.listHistory({ itemId: app.film })[0]?.data).toMatchObject({
      what: "a monitoring change for 1 version of",
    });

    const movie = await app.post("/wanted/unmonitor", [["ids", `item:${String(app.film)}`]]);
    expect(flashOf(movie)).toContain("Their further versions are not searched for either.");
    expect(app.wantedFor()).toEqual([]);
    expect(app.versions.byId(id)?.monitor).toBe(true);
  });
});
