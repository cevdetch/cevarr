import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createImportPipeline } from "../../src/core";
import type { GrabDecision, Release } from "../../src/core";
import { wantedQueries } from "../../src/core/search-and-grab";
import { testGrabDecision } from "../fixtures/grab-decision";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

interface Fixture {
  readonly app: LibraryApp;
  readonly decision: GrabDecision;
  readonly id: number;
  /** Ids in the order of the absolute numbers 1 to 4: two seasons of two episodes. */
  readonly episodes: readonly number[];
}

async function boot(module: "anime" | "tv" = "anime"): Promise<Fixture> {
  const app = await bootLibraryApp({ modules: ["tv", "anime"] });
  cleanups.push(app.close);
  const id = app.addSeries("Frieren");
  app.db.run("UPDATE items SET module = ? WHERE id = ?", [module, id]);
  app.insert("item_titles", { item_id: id, language: "ja", title: "Sousou no Frieren" });
  const episodes = [1, 2].flatMap((season) => {
    const seasonId = app.addSeason(id, season);
    return [1, 2].map((number) =>
      app.addEpisode({ seriesId: id, seasonId, number }, { absolute: (season - 1) * 2 + number }),
    );
  });
  return { app, decision: testGrabDecision(app.db), id, episodes };
}

function release(title: string): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: null,
    indexer: "Low",
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${title}`,
  };
}

function addDownload({ app, id }: Fixture, title: string, status = "completed"): number {
  const client = app.downloads.createDownloadClient({
    name: "Client",
    type: "qbittorrent",
    baseUrl: "http://client.test",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  return app.downloads.createDownload({
    itemId: id,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: title,
    clientId: title,
    category: "anime",
    status,
    size: 0,
  }).id;
}

function wantedIds({ decision, id }: Fixture): readonly (number | null)[] {
  return decision.wantedTargets(id).map((target) => target.episodeId);
}

function queriesOf({ app, decision, id }: Fixture, count: number): readonly string[] {
  const item = app.library.findItemById(id);
  return item === null
    ? []
    : wantedQueries({ library: app.library, grabDecision: decision }, item, decision.wantedTargets(id).slice(-count));
}

describe("searching for anime", () => {
  test("asks for the absolute number after the season and episode", async () => {
    expect(queriesOf(await boot(), 1)).toEqual(["Frieren S02E02", "Frieren 04"]);
  });

  test("asks for the original title in Latin letters as well", async () => {
    const fixture = await boot();
    fixture.app.insert("item_titles", { item_id: fixture.id, language: "ja", title: "葬送のフリーレン" });
    fixture.app.db.run("UPDATE items SET original_language = 'ja'");

    expect(queriesOf(fixture, 1)).toEqual([
      "Frieren S02E02",
      "Frieren 04",
      "Sousou no Frieren S02E02",
      "Sousou no Frieren 04",
    ]);
  });

  test("TV keeps to its own title without a language in the profile", async () => {
    const fixture = await boot("tv");
    fixture.app.db.run("UPDATE items SET original_language = 'ja'");

    expect(queriesOf(fixture, 1)).toEqual(["Frieren S02E02"]);
  });

  test("TV asks for the season and episode only", async () => {
    expect(queriesOf(await boot("tv"), 1)).toEqual(["Frieren S02E02"]);
  });
});

describe("matching by absolute number", () => {
  test("the release is grabbed for the episode it counts to, by any title", async () => {
    const { decision, episodes } = await boot();

    const plan = decision.plan("anime", [
      release("[Group] Frieren - 03 [1080p]"),
      release("[Group] Sousou no Frieren - 04 [1080p]"),
      release("[Group] Frieren - 01-02 [1080p]"),
      release("[Group] Frieren - 09 [1080p]"),
      release("[Group] Frieren 2nd Season - 01 [1080p]"),
    ]);

    expect(plan.grabs.map(({ target, release: { title } }) => [target.episodeId, title])).toEqual([
      [episodes[2] ?? 0, "[Group] Frieren - 03 [1080p]"],
      [episodes[3] ?? 0, "[Group] Sousou no Frieren - 04 [1080p]"],
    ]);
  });

  test("a four-digit episode behind a season is grabbed, for TV as well", async () => {
    const { app, decision, id } = await boot("tv");
    const seasonId = app.addSeason(id, 21);
    const episode = app.addEpisode({ seriesId: id, seasonId, number: 1071 });

    const plan = decision.plan("tv", [release("Frieren.S21E1071.1080p.WEB-DL-GRP")]);

    expect(plan.grabs.map(({ target }) => target.episodeId)).toEqual([episode]);
  });

  test("TV takes no release by absolute number", async () => {
    const { decision } = await boot("tv");

    expect(decision.plan("tv", [release("[Group] Frieren - 03 [1080p] WEB-DL")]).grabs).toEqual([]);
  });

  test("a release under the original title is grabbed by its season and episode", async () => {
    const { app, decision, episodes } = await boot();
    app.db.run("UPDATE items SET original_language = 'ja'");

    const plan = decision.plan("anime", [release("Sousou.no.Frieren.S02E01.1080p.WEB-DL-GRP")]);

    expect(plan.grabs.map(({ target }) => target.episodeId)).toEqual([episodes[2] ?? 0]);
  });

  test("two series of one title are left to a person", async () => {
    const { app, decision } = await boot();
    app.db.run("UPDATE items SET module = 'anime' WHERE id = ?", [app.addSeries("Frieren")]);

    expect(decision.plan("anime", [release("[Group] Frieren - 03 [1080p]")]).grabs).toEqual([]);
  });

  test("a search for one episode turns down the others", async () => {
    const { decision, id, episodes } = await boot();
    const found = ["Frieren - 03", "Frieren - 02", "Frieren - 01-04", "Frieren S2 - 03"].map((name) =>
      release(`[Group] ${name} [1080p]`),
    );

    const ranked = decision.rank(id, found, { part: { field: "episode", id: episodes[2] ?? 0 } });
    const reasons = Object.fromEntries(ranked.map((entry) => [entry.release.title, entry.reason]));

    expect(reasons["[Group] Frieren - 03 [1080p]"]).toBeNull();
    expect(reasons["[Group] Frieren - 02 [1080p]"]).toBe("Another episode");
    expect(reasons["[Group] Frieren - 01-04 [1080p]"]).toBeNull();
  });

  test("a failed release is replaced by one of the same episode, however it is numbered", async () => {
    const { decision, id } = await boot();
    const replaced = (currentTitle: string, title: string): boolean =>
      decision.replacement(id, { currentTitle, releases: [release(title)], excludeTitles: new Set() }) !== null;

    expect(replaced("[A] Frieren - 03 [1080p]", "[B] Frieren - 03 [1080p]")).toBe(true);
    expect(replaced("[A] Frieren - 03 [1080p]", "Frieren.S02E01.1080p.WEB-DL-B")).toBe(true);
    expect(replaced("Frieren.S02E01.1080p.WEB-DL-A", "[B] Frieren - 03 [1080p]")).toBe(true);
    expect(replaced("[A] Frieren - 03 [1080p]", "[B] Frieren - 04 [1080p]")).toBe(false);
    expect(replaced("[A] Frieren - 08 [1080p]", "[B] Frieren - 09 [1080p]")).toBe(false);
    expect(replaced("[A] Frieren - 01-04 [1080p]", "[B] Frieren - 04 [1080p]")).toBe(false);
  });

  test("a batch in flight covers its episodes only", async () => {
    const fixture = await boot();
    addDownload(fixture, "[Group] Frieren - 01-03 [1080p]", "downloading");

    expect(wantedIds(fixture)).toEqual([fixture.episodes[3] ?? 0]);
  });

  test("a file that is not linked counts for its episode", async () => {
    const fixture = await boot();
    fixture.app.addFile(fixture.id, "[Group] Frieren - 03 [1080p].mkv");

    expect(wantedIds(fixture)).toEqual([0, 1, 3].map((index) => fixture.episodes[index] ?? 0));
  });
});

test("a batch is imported file by file into the seasons", async () => {
  const fixture = await boot();
  const { app, id, episodes } = fixture;
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-absolute-"));
  cleanups.push(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const root = app.library.addRootFolder("anime", path.join(directory, "library"));
  app.library.updateItemRootFolder(id, root.id);
  const source = path.join(directory, "batch");
  mkdirSync(source);
  for (const number of ["01", "02v2", "03", "NCOP 04"]) {
    writeFileSync(path.join(source, `[Group] Sousou no Frieren - ${number} [1080p].mkv`), number);
  }
  const pipeline = createImportPipeline(app);

  await pipeline.importDownload(addDownload(fixture, "[Group] Sousou no Frieren (01-03) [1080p]"), {
    sourcePath: source,
  });

  const files = app.db
    .query<{ name: string; episode: number | null }, []>(
      `SELECT m.relative_path AS name, e.episode_id AS episode FROM media_files m
       LEFT JOIN episode_files e ON e.media_file_id = m.id ORDER BY m.relative_path`,
    )
    .all();
  expect(files).toEqual([
    { name: "Frieren/Season 1/Frieren - S01E01 - Episode 1.mkv", episode: episodes[0] ?? 0 },
    { name: "Frieren/Season 1/Frieren - S01E02 - Episode 2.mkv", episode: episodes[1] ?? 0 },
    { name: "Frieren/Season 2/Frieren - S02E01 - Episode 1.mkv", episode: episodes[2] ?? 0 },
    { name: "Frieren/[Group] Sousou no Frieren - NCOP 04 [1080p].mkv", episode: null },
  ]);
});
