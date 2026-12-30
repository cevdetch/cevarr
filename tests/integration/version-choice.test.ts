/* eslint-disable import/max-dependencies -- the choice runs over the real services */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createGrabDecision,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createMediaFilesRepository,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { IndexerRegistry, Release } from "../../src/core";
import { AlreadyGrabbedError } from "../../src/core/downloads/already-grabbed-error";
import { betterFileOnDisk } from "../../src/core/import/worse-files";
import { createVersionsRepository } from "../../src/core/library/versions";
import { asksForLanguages, wordRefusal } from "../../src/core/releases/version-choice";
import { createWanted } from "../../src/core/releases/wanted";
import { searchAndGrab } from "../../src/core/search-and-grab";
import { lastSearches } from "../../src/core/search-outcomes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];
const directories: string[] = [];
const servers: { readonly stop: (force?: boolean) => unknown }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const database of databases.splice(0)) {
    database.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const HD = "Film.2020.1080p.WEB-DL.x264-GRP";
const HD_OTHER = "Film.2020.1080p.WEB-DL.x264-OTHER";
const HD_CUT = "Film.2020.Final.Cut.1080p.WEB-DL.x264-GRP";
const UHD = "Film.2020.2160p.WEB-DL.x265-GRP";
const UHD_OTHER = "Film.2020.2160p.WEB-DL.x265-OTHER";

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

/** A qBittorrent that holds these torrents, by hash. */
function startClient(held: ReadonlySet<string>): string {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
      }
      if (pathname === "/api/v2/torrents/info") {
        return Response.json([...held].map((hash) => ({ hash, name: hash, state: "uploading", progress: 1 })));
      }
      return pathname === "/api/v2/torrents/categories" ? Response.json({}) : new Response("Ok.");
    },
  });
  servers.push(server);
  return `http://localhost:${String(server.port)}`;
}

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
function boot(module: "movies" | "tv" = "movies") {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-version-choice-"));
  directories.push(directory);
  const database = createTestDatabase("cevarr-version-choice-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  const seenReleases = createSeenReleases(db);
  const versions = createVersionsRepository(db);
  const row = createIndexerRegistry(db, logger, settings).add({
    name: "Only",
    url: "http://only.test",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  const offered: Release[] = [];
  const indexers = {
    enabled: () => [row],
    select: () => [row],
    findById: () => row,
    // eslint-disable-next-line eslint/require-await -- stands in for a request
    search: async (): Promise<readonly Release[]> => offered,
  } as unknown as IndexerRegistry;
  const inClient = new Set<string>();
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: startClient(inClient),
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const grabDecision = createGrabDecision({
    db,
    library,
    releases,
    downloads,
    indexers,
    seenReleases,
    settings,
    logger,
  });
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    indexers,
    settings,
    logger,
    grabDecision,
  });
  const context = { db, logger, settings, library, indexers, downloads, downloadsService, grabDecision, seenReleases };
  const profile = (resolution: string, languages: readonly string[] = []): number =>
    releases.createQualityProfile({
      name: `${resolution} ${languages.join(" ")}`,
      mediaType: module,
      qualities: [{ resolution, source: "WEB-DL" }],
      codecPreference: [],
      hdrPreference: [],
      languages,
      cutoff: 0,
    }).id;
  const [hd, uhd] = [profile("1080p"), profile("2160p")];
  const { id: itemId } = library.upsertItem({
    module,
    type: module === "movies" ? "movie" : "series",
    title: "Film",
    sortTitle: "Film",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });
  releases.setItemQualityProfile(itemId, hd);

  const addFile = (title: string, versionId: number | null = null): void => {
    const file = path.join(directory, `${title}.mkv`);
    writeFileSync(file, title);
    mediaFiles.createMediaFile({
      itemId,
      path: file,
      relativePath: `${title}.mkv`,
      size: 1000,
      quality: null,
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
      versionId,
    });
  };
  const addDownload = (title: string, status: string, versionId: number | null = null): number =>
    downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: title,
      clientId: hashOf(title),
      category: "",
      status,
      size: 0,
      versionId,
    }).id;
  /** The versions something may be grabbed for. */
  const wantedFor = (): (number | null)[] => grabDecision.wantedTargets(itemId).map(({ versionId }) => versionId);
  /** What would be grabbed out of these, as version and title. */
  const planned = (...titles: readonly string[]): (readonly [number | null, string])[] =>
    grabDecision
      .plan(
        module,
        titles.map((title) => release(title)),
      )
      .grabs.map((grab) => [grab.target.versionId, grab.release.title] as const);
  const wanted = createWanted({ db, settings });
  /** Every download of the film, as version, title and status. */
  const queue = (): (readonly [number | null, string, string])[] =>
    downloads
      .listDownloadsByItem(itemId)
      .toSorted((left, right) => left.id - right.id)
      .map((download) => [download.versionId, download.releaseTitle, download.status] as const);

  return {
    db,
    library,
    releases,
    downloads,
    versions,
    settings,
    context,
    grabDecision,
    downloadsService,
    wanted,
    itemId,
    hd,
    uhd,
    profile,
    offered,
    inClient,
    addFile,
    addDownload,
    wantedFor,
    planned,
    queue,
  };
}

type App = ReturnType<typeof boot>;

function add4k(app: App, more: Partial<Parameters<App["versions"]["add"]>[0]> = {}): number {
  return app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: app.uhd, ...more }).id;
}

function itemOf(app: App): NonNullable<ReturnType<App["library"]["findItemById"]>> {
  const item = app.library.findItemById(app.itemId);
  if (item === null) {
    throw new Error("expected the item");
  }
  return item;
}

describe("what is wanted of a title with versions", () => {
  test("each version is wanted on its own", () => {
    const app = boot();
    const uhd = add4k(app);
    expect(app.wantedFor()).toEqual([null, uhd]);
    expect(app.wanted.missing("movies")).toHaveLength(2);
    expect(app.wanted.standings([app.itemId]).get(app.itemId)).toMatchObject({ status: "wanted", missing: 2 });

    app.addFile(HD);
    expect(app.wantedFor()).toEqual([uhd]);
    expect(app.wanted.overview(["movies"]).missing).toEqual([
      { itemId: app.itemId, episodeId: null, versionId: uhd, module: "movies" },
    ]);
    expect(app.wanted.statuses([app.itemId]).get(app.itemId)).toBe("wanted");

    app.addFile(UHD, uhd);
    expect(app.wantedFor()).toEqual([]);
    expect(app.wanted.statuses([app.itemId]).get(app.itemId)).toBe("available");
  });

  test("a file of a version is none of the title's own", () => {
    const app = boot();
    app.addFile(UHD, add4k(app));
    expect(app.wantedFor()).toEqual([null]);
    expect(app.wanted.releaseStates([app.itemId], "2030-01-01").items.get(app.itemId)).toBe("missing");
  });

  test("a download holds back only its own version", () => {
    const app = boot();
    const uhd = add4k(app);
    app.addDownload(UHD, "downloading", uhd);
    expect(app.wantedFor()).toEqual([null]);
    app.addFile(HD);
    expect(app.wanted.statuses([app.itemId]).get(app.itemId)).toBe("downloading");
  });

  test("a paused version and one of an unmonitored title are not searched for", () => {
    const app = boot();
    add4k(app, { monitor: false });
    expect(app.wantedFor()).toEqual([null]);
    add4k(app, { name: "Cut" });
    app.library.updateItemMonitor(app.itemId, false);
    expect(app.wantedFor()).toEqual([]);
  });

  test("a failure is answered only by its own version", () => {
    const app = boot();
    const uhd = add4k(app);
    app.addDownload(UHD, "failed", uhd);
    app.addDownload(HD, "downloading");
    app.addFile(HD_OTHER);
    const shown = (): (string | undefined)[] | undefined =>
      app.wanted
        .downloads([app.itemId])
        .get(app.itemId)
        ?.map((download) => download.status);
    expect(shown()).toEqual(["failed", "downloading"]);
    app.addFile(UHD_OTHER, uhd);
    expect(shown()).toEqual(["downloading"]);
  });

  test("a library that keeps no versions looks at the title alone", () => {
    const app = boot("tv");
    add4k(app);
    expect(app.wantedFor()).toEqual([]);
    expect(app.wanted.standings([app.itemId]).get(app.itemId)).toMatchObject({ missing: 0 });
  });
});

describe("which release a version takes", () => {
  test("each takes what its profile asks for", () => {
    const app = boot();
    const uhd = add4k(app);
    expect(app.planned(UHD, HD)).toEqual([
      [null, HD],
      [uhd, UHD],
    ]);
    app.addFile(HD);
    expect(app.planned(UHD, HD_OTHER)).toEqual([[uhd, UHD]]);
  });

  test("one release goes to one version, and the other takes the next", () => {
    const app = boot();
    const second = add4k(app, { name: "Second", qualityProfileId: app.hd });
    expect(app.planned(HD)).toEqual([[null, HD]]);
    const both = app.planned(HD, HD_OTHER);
    expect(new Set(both.map(([versionId]) => versionId))).toEqual(new Set([null, second]));
    expect(new Set(both.map(([, title]) => title))).toEqual(new Set([HD, HD_OTHER]));
  });

  test("the version that needs a word chooses first", () => {
    const app = boot();
    const cut = add4k(app, { name: "Final Cut", qualityProfileId: app.hd, mustHave: ["final cut"] });
    expect(app.planned(HD)).toEqual([[null, HD]]);
    expect(app.planned(HD_CUT)).toEqual([[cut, HD_CUT]]);
    expect(app.planned(HD_CUT, HD)).toEqual([
      [cut, HD_CUT],
      [null, HD],
    ]);
  });

  test("words count for a release below the cutoff as well", () => {
    const app = boot();
    const { id: ladder } = app.releases.createQualityProfile({
      name: "Ladder",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "WEB-DL" },
        { resolution: "1080p", source: "WEB-DL" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    const cut = add4k(app, { name: "Final Cut", qualityProfileId: ladder, mustHave: ["Final Cut"] });
    app.addFile(HD);
    expect(app.planned(HD_OTHER)).toEqual([]);
    expect(app.planned(HD_CUT)).toEqual([[cut, HD_CUT]]);
  });

  test("a manual search is judged for the version it is made for", () => {
    const app = boot();
    const versionId = add4k(app, { mustNotHave: ["OTHER"] });
    const found = [HD, UHD, UHD_OTHER].map((title) => release(title));
    const accepted = (id?: number): string[] =>
      app.grabDecision
        .rank(app.itemId, found, { versionId: id })
        .flatMap((entry) => (entry.accepted ? [entry.release.title] : []));
    expect(accepted()).toEqual([HD]);
    expect(accepted(versionId)).toEqual([UHD]);
    const refused = app.grabDecision
      .rank(app.itemId, found, { versionId })
      .find((entry) => entry.release.title === UHD_OTHER);
    expect(refused).toMatchObject({
      refusal: "profile",
      reason: 'The version "4K" takes no release with "OTHER" in its name',
    });
  });

  test("the file on disk that is better is one of the same version", () => {
    const app = boot();
    const versionId = add4k(app);
    app.addFile("Film.2020.2160p.BluRay.x265-GRP", versionId);
    const context = { ...app.context, settings: app.settings };
    expect(betterFileOnDisk(context, itemOf(app), { title: HD })).toBeNull();
    expect(betterFileOnDisk(context, itemOf(app), { title: HD, versionId })).not.toBeNull();
  });

  test("the audio languages of a version are asked for as well", () => {
    const app = boot();
    const item = { id: app.itemId, module: "movies" } as const;
    expect(asksForLanguages(app.db, item)).toBe(false);
    add4k(app, { qualityProfileId: app.profile("2160p", ["tr"]) });
    expect(asksForLanguages(app.db, item)).toBe(true);
  });
});

function judge(title: string, mustHave: readonly string[], mustNotHave: readonly string[] = []): boolean {
  return wordRefusal(title, { name: "X", mustHave, mustNotHave }) === null;
}

describe("the words of a version", () => {
  test.each([
    ["Film.2020.Directors.Cut.1080p", ["Director's Cut"], true],
    ["Film 2020 DIRECTOR’S CUT 1080p", ["directors cut"], true],
    ["Film.2020.Uncut.1080p", ["Cut"], false],
    ["Film.2020.HDR10.1080p", ["HDR"], false],
    ["Film.2020.HDR10.1080p", ["HDR", "HDR10"], true],
    ["Film.2020.HDR10+.1080p", ["HDR10+"], true],
    ["Film.2020.1080p", [], true],
    ["Film.2020.1080p", [" ", "."], true],
  ])("%s with one of %j: %p", (title, mustHave, suits) => {
    expect(judge(title, mustHave)).toBe(suits);
  });

  test("an unwanted word outweighs a needed one", () => {
    expect(judge("Film.2020.IMAX.HDR.1080p", ["IMAX"], ["HDR"])).toBe(false);
    expect(judge("Film.2020.IMAX.1080p", ["IMAX"], ["HDR", "."])).toBe(true);
  });
});

describe("grabbing for a version", () => {
  test("one search serves every version, and is remembered as such", async () => {
    const app = boot();
    const uhd = add4k(app);
    app.offered.push(release(UHD), release(HD));
    const pressed = await searchAndGrab(app.context, { module: "movies", item: itemOf(app) });
    expect(pressed.message).toContain("Grabbed 2 releases");
    expect(app.queue()).toEqual([
      [null, HD, "grabbed"],
      [uhd, UHD, "grabbed"],
    ]);
    expect(lastSearches(app.db, app.itemId).item).toMatchObject({ found: 2, rejected: 0 });
  });

  test("the reason for nothing is that of the version searched for", async () => {
    const app = boot();
    add4k(app, { mustHave: ["IMAX"] });
    app.addFile(HD);
    app.offered.push(release(UHD));
    const pressed = await searchAndGrab(app.context, { module: "movies", item: itemOf(app) });
    expect(pressed.message).toContain('needs "IMAX" in the name');
    expect(app.queue()).toEqual([]);
  });

  test("a release one version has cannot be taken for another", async () => {
    const app = boot();
    const versionId = add4k(app);
    app.addDownload(UHD, "downloading");
    const again = app.downloadsService.grab({
      itemId: app.itemId,
      releaseTitle: UHD,
      link: linkOf(UHD),
      versionId,
    });
    await expect(again).rejects.toBeInstanceOf(AlreadyGrabbedError);
  });

  test("a retry stays with its version and its profile", async () => {
    const app = boot();
    const uhd = add4k(app);
    const failed = app.addDownload(UHD, "failed", uhd);
    app.addDownload(HD, "downloading");
    app.offered.push(release(HD_OTHER), release(UHD_OTHER));
    const retried = await app.downloadsService.retryDownload(failed);
    expect(retried).toMatchObject({ grabbed: true, releaseTitle: UHD_OTHER });
    expect(app.queue().at(-1)).toEqual([uhd, UHD_OTHER, "grabbed"]);
  });

  test("a release whose files are gone is imported again for the version that asks", async () => {
    const app = boot();
    const versionId = add4k(app);
    app.addDownload(UHD, "imported");
    // The other version has a file, which stands for nothing here.
    app.addFile(UHD_OTHER, versionId);
    app.inClient.add(hashOf(UHD));
    await app.downloadsService.grab({ itemId: app.itemId, releaseTitle: UHD, link: linkOf(UHD), versionId });
    expect(app.queue()).toEqual([[versionId, UHD, "grabbed"]]);
  });
});
