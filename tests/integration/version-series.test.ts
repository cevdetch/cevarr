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

function hashOf(title: string): string {
  return new Bun.CryptoHasher("sha1").update(title).digest("hex");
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
    link: `magnet:?xt=urn:btih:${hashOf(title)}`,
  };
}

const hd = (episode: number): string => `Show.S01E${String(episode).padStart(2, "0")}.1080p.WEB-DL.x264-GRP`;
const uhd = (episode: number): string => `Show.S01E${String(episode).padStart(2, "0")}.2160p.WEB-DL.x265-GRP`;

/** A series with aired episodes, and further versions in 4K. */
// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
async function boot(count = 2) {
  const app = await bootLibraryApp({ modules: ["tv", "anime"] });
  opened.push(app);
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-version-series-"));
  directories.push(directory);
  const versions = createVersionsRepository(app.db);
  const [hdProfile, uhdProfile] = ["1080p", "2160p"].map(
    (resolution) =>
      app.releases.createQualityProfile({
        name: `Only ${resolution}`,
        mediaType: "tv",
        qualities: [{ resolution, source: "WEB-DL" }],
        codecPreference: [],
        hdrPreference: [],
        languages: [],
        cutoff: 0,
      }).id,
  );
  const show = app.addSeries("Show");
  app.releases.setItemQualityProfile(show, hdProfile ?? null);
  const seasonId = app.addSeason(show, 1);
  const episodes = Array.from({ length: count }, (_, index) =>
    app.addEpisode({ seriesId: show, seasonId, number: index + 1 }),
  );
  app.downloads.createDownloadClient({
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
    versions.add({ itemId: show, name: "4K", qualityProfileId: uhdProfile ?? null, ...more });
  const addFile = (name: string, held: readonly number[], versionId: number | null = null): number => {
    const file = path.join(directory, name);
    writeFileSync(file, name);
    const id = app.addFile(show, name, { path: file, episodes: held });
    app.db.query("UPDATE media_files SET version_id = ? WHERE id = ?").run(versionId, id);
    return id;
  };
  /** Every download of the series, as version and title. */
  const queue = (): (readonly [number | null, string])[] =>
    app.downloads
      .listDownloadsByItem(show)
      .toSorted((left, right) => left.releaseTitle.localeCompare(right.releaseTitle))
      .map((download) => [download.versionId, download.releaseTitle] as const);
  const wanted = createWanted({ db: app.db, settings: app.settings });
  /** What is wanted, as version and episode. */
  const missing = (): (readonly [number | null, number | null])[] =>
    wanted.missing("tv").map(({ versionId, episodeId }) => [versionId, episodeId] as const);
  return {
    ...app,
    directory,
    versions,
    show,
    seasonId,
    base: `/tv/${String(show)}`,
    episode: (number: number): number => episodes[number - 1] ?? 0,
    offer,
    add4k,
    addFile,
    queue,
    wanted,
    missing,
  };
}

/** The row of an episode as text. */
function rowOf(html: string, episodeId: number): string {
  const row = new RegExp(`<tr id="episode-${String(episodeId)}">.*?</tr>`, "su").exec(html)?.[0] ?? "";
  return row
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

describe("a series with only its own version", () => {
  test("offers another one and names none", async () => {
    const app = await boot();
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    const { html } = await app.get(app.base);
    expect(html).toContain(`href="${app.base}/versions/new"`);
    expect(html).not.toContain('id="versions"');
    expect(html).not.toContain("<th>Version</th>");
    expect(rowOf(html, app.episode(1))).not.toContain("Main");
    expect(html).toContain('<span class="season__counts">1 of 2 on disk, 1 missing</span>');
  });
});

describe("a series with a further version", () => {
  test("gets one from its page, in the library of anime too", async () => {
    const app = await boot();
    const added = await app.post(`${app.base}/versions`, [
      ["name", "4K"],
      ["monitor", "true"],
    ]);
    expect(added.headers.get("location")).toBe(`${app.base}#versions`);
    const list = await app.get("/tv?view=list");
    expect(list.html).toContain("+ 4K");

    app.db.query("UPDATE items SET module = 'anime' WHERE id = ?").run(app.show);
    const [anime, form] = await Promise.all([
      app.get(`/anime/${String(app.show)}`),
      app.get(`/anime/${String(app.show)}/versions/new`),
    ]);
    expect(anime.html).toContain('id="versions"');
    expect(form.status).toBe(200);
  });

  test("shows what each version has of every episode", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    app.addFile("Show S01E02.mkv", [app.episode(2)]);
    const copy = app.addFile("Show S01E02 - 4K.mkv", [app.episode(2)], id);

    const { html } = await app.get(app.base);

    const first = rowOf(html, app.episode(1));
    expect(first).toContain("Main On disk");
    expect(first).toContain("4K: Missing.");
    expect(first).toContain("Main: 1080p WEB-DL");
    expect(first).toContain("Search and grab");
    const second = rowOf(html, app.episode(2));
    expect(second).toContain("4K: On disk.");
    expect(second).toContain("4K: 1080p WEB-DL");
    expect(second).not.toContain("Search and grab");
    expect(html).toContain(`/files/${String(copy)}/episodes`);
    expect(html).toContain("2 of 2 on disk; 4K: 1 of 2 on disk");
    expect(html).toContain("1 wanted: ");
    expect(html).toContain("<th>Version</th>");
    expect(html).toContain(`episode=${String(app.episode(1))}&version=${String(id)}`);
  });

  test("shows how each version stands", async () => {
    const app = await boot(1);
    const { id } = app.add4k();
    const statuses = async (): Promise<string[]> => {
      const { html } = await app.get(app.base);
      const card = /<article class="card" id="versions">.*?<\/article>/su.exec(html)?.[0] ?? "";
      return [...card.matchAll(/class="badge[^>]*>(?<status>[^<]+)</gu)].map(({ groups }) => String(groups?.status));
    };
    const lower = async (): Promise<string[]> => {
      const shown = await statuses();
      return shown.map((status) => status.toLowerCase());
    };
    expect(await lower()).toEqual(["wanted", "wanted"]);
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    app.versions.update(id, { monitor: false });
    expect(await lower()).toEqual(["available", "paused"]);
    app.versions.update(id, { monitor: true });
    app.library.updateItemMonitor(app.show, false);
    expect(await lower()).toEqual(["available", "no file"]);
  });

  test("describes the asked version on the search page", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer();
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    const pages = await Promise.all(
      [
        `episode=${String(app.episode(1))}`,
        `episode=${String(app.episode(1))}&version=${String(id)}`,
        `season=${String(app.seasonId)}`,
        `season=${String(app.seasonId)}&version=${String(id)}`,
      ].map(async (part) => app.get(`${app.base}/search?query=Show&${part}`)),
    );
    expect(pages.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    const [ownEpisode, episode, ownSeason, season] = pages.map(({ html }) => html);
    expect(ownEpisode).toContain("On disk: 1080p WEB-DL");
    expect(episode).toContain("Nothing on disk yet.");
    expect(ownSeason).toContain("1 of 2 on disk, 1 missing.");
    expect(season).toContain("0 of 2 on disk, 2 missing.");
  });

  test("goes with its files when it is removed", async () => {
    const app = await boot(1);
    const { id } = app.add4k();
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    app.addFile("Show S01E01 - 4K.mkv", [app.episode(1)], id);
    const removed = await app.post(`${app.base}/versions/${String(id)}/delete`, [["deleteFiles", "on"]]);
    expect(removed.status).toBe(303);
    expect(existsSync(path.join(app.directory, "Show S01E01 - 4K.mkv"))).toBe(false);
    expect(existsSync(path.join(app.directory, "Show S01E01.mkv"))).toBe(true);
    expect(app.missing()).toEqual([]);
  });
});

describe("searching for the versions of a series", () => {
  test("one press takes a release for each version", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(hd(1), uhd(1), hd(2), uhd(2));
    await app.post(`${app.base}/auto-search`, [["episode", String(app.episode(1))]]);
    expect(app.queue()).toEqual([
      [null, hd(1)],
      [id, uhd(1)],
    ]);
  });

  test("a press for one version leaves the other alone", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(hd(1), uhd(1), hd(2), uhd(2));
    await app.post(`${app.base}/auto-search`, [["version", String(id)]]);
    expect(app.queue()).toEqual([
      [id, uhd(1)],
      [id, uhd(2)],
    ]);
  });

  test("a release chosen by hand goes to the chosen version", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(uhd(1));
    const grabbed = await app.post("/tv/grab", [
      ["itemId", String(app.show)],
      ["episode", String(app.episode(1))],
      ["version", String(id)],
      ["title", uhd(1)],
      ["link", `magnet:?xt=urn:btih:${hashOf(uhd(1))}`],
    ]);
    expect(grabbed.status).toBe(303);
    expect(app.queue()).toEqual([[id, uhd(1)]]);
    const { html } = await app.get(app.base);
    expect(rowOf(html, app.episode(1))).toContain("4K: Downloading.");
  });

  test("selected rows are searched for exactly as they were ticked", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.offer(hd(1), uhd(1), hd(2), uhd(2));
    const page = await app.get("/wanted");
    expect(page.html).toContain(">2 episodes<");

    const answer = await app.post("/wanted/search", [
      ["ids", `episode:${String(app.episode(1))}`],
      ["ids", `episode:${String(app.episode(2))}:${String(id)}`],
      ["return", "/wanted"],
    ]);

    expect(app.queue()).toEqual([
      [null, hd(1)],
      [id, uhd(2)],
    ]);
    expect(flashOf(answer)).toContain("Searched 2 of 2 selected.");
  });

  test("rows beyond the limit stay ticked, each with its version", async () => {
    const app = await boot(6);
    const { id } = app.add4k();
    const numbers = [1, 2, 3, 4, 5, 6];
    app.offer(...numbers.flatMap((number) => [hd(number), uhd(number)]));

    const answer = await app.post("/wanted/search", [
      ...numbers.flatMap((number) => [
        ["ids", `episode:${String(app.episode(number))}`] as const,
        ["ids", `episode:${String(app.episode(number))}:${String(id)}`] as const,
      ]),
      ["return", "/wanted"] as const,
    ]);

    const taken = app.queue();
    expect(taken).toHaveLength(10);
    const selected = new URL(answer.headers.get("location") ?? "", "http://localhost").searchParams.getAll("selected");
    const left = app
      .missing()
      .map(
        ([versionId, episodeId]) => `episode:${String(episodeId)}${versionId === null ? "" : `:${String(versionId)}`}`,
      );
    expect(left).toHaveLength(2);
    expect(selected.toSorted((one, other) => one.localeCompare(other))).toEqual(
      left.toSorted((one, other) => one.localeCompare(other)),
    );
    expect(flashOf(answer)).toContain("Searched 10 of 12 selected.");
  });

  test("an episode is unmonitored for all versions at once", async () => {
    const app = await boot(1);
    const { id } = app.add4k();
    const key = `episode:${String(app.episode(1))}`;
    const answer = await app.post("/wanted/unmonitor", [
      ["ids", key],
      ["ids", `${key}:${String(id)}`],
      ["return", "/wanted"],
    ]);
    expect(flashOf(answer)).toContain("Unmonitored 1 wanted episode. An episode that is not monitored");
    expect(app.missing()).toEqual([]);
    await app.post(undoPath(answer));
    expect(app.missing()).toHaveLength(2);
  });
});

describe("a file that names no known episode", () => {
  test("stops only the version it belongs to", async () => {
    const app = await boot();
    const { id } = app.add4k();
    const file = app.addFile("Extra - 4K.mkv", [], id);
    expect(app.missing()).toEqual([
      [null, app.episode(1)],
      [null, app.episode(2)],
    ]);
    expect(app.wanted.overview(["tv"]).stopped).toEqual([
      { itemId: app.show, module: "tv", title: "Show", files: [file], partly: true },
    ]);
    const [page, wanted, link] = await Promise.all([
      app.get(app.base),
      app.get("/wanted"),
      app.get(`${app.base}/files/${String(file)}/episodes`),
    ]);
    expect(page.html).toContain("any episode of that version of this series on its own.");
    expect(page.html).toContain("<span>Version 4K</span>");
    expect(rowOf(page.html, app.episode(1))).toContain("4K: Unknown.");
    expect(wanted.html).toContain("does not search for every version of this series on its own.");
    expect(link.status).toBe(200);
    expect(link.html).toContain("Version 4K");

    const pressed = await app.post(`${app.base}/auto-search`, [["version", String(id)]]);
    expect(flashOf(pressed)).toContain(String.raw`any episode of the version \"4K\" of this series on its own.`);
  });

  test("does not stop a series whose version is paused", async () => {
    const app = await boot();
    const { id } = app.add4k({ monitor: false });
    app.addFile("Extra - 4K.mkv", [], id);
    expect(app.wanted.overview(["tv"]).stopped).toEqual([]);
    expect(app.wanted.standings([app.show]).get(app.show)?.stopped).toBe(false);
  });

  test("is linked beside the files of the other versions", async () => {
    const app = await boot();
    const { id } = app.add4k();
    app.addFile("Show S01E01.mkv", [app.episode(1)]);
    app.addFile("Show S01E02 - 4K.mkv", [app.episode(2)], id);
    const file = app.addFile("Extra - 4K.mkv", [], id);
    const address = `${app.base}/files/${String(file)}/episodes`;
    const { html } = await app.get(address);
    // Only the episode the version has already says so.
    expect(html.match(/Has a file/gu)).toHaveLength(1);

    await app.post(address, [["episode", String(app.episode(1))]]);
    expect(app.missing()).toEqual([[null, app.episode(2)]]);
  });
});

test("an episode that has not aired is wanted in no version", async () => {
  const app = await boot(1);
  app.add4k();
  app.db.query("UPDATE episodes SET air_date = ? WHERE series_id = ?").run(FUTURE, app.show);
  expect(app.missing()).toEqual([]);
  const { html } = await app.get(app.base);
  expect(rowOf(html, app.episode(1))).toContain("4K: Not yet aired.");
});
