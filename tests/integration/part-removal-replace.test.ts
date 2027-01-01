import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createGrabDecision,
  createImportPipeline,
  createLogger,
  createMediaFilesRepository,
  createReleasesRepository,
  createSeenReleases,
} from "../../src/core";
import type { DeletedDownloadOutcome } from "../../src/core/downloads/service";
import { createTorznabAdapter } from "../../src/core/indexers/torznab";
import { executePartRemoval } from "../../src/core/library/part-removal";
import { planPartRemoval } from "../../src/core/library/part-removal-plan";
import { createVersionsRepository } from "../../src/core/library/versions";
import {
  createReplacementRequestsRepository,
  resolveReplacementsForFiles,
} from "../../src/core/releases/replacement-requests";
import { removeRows } from "../../src/core/removed-rows";
import { listSnapshots, purgeSnapshot } from "../../src/core/undo";
import { readFlash } from "../../src/ui/flash";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const BAD_HASH = "aabbccddeeff00112233445566778899aabbccdd";
// Base32 encoding of BAD_HASH.
const BAD_BASE32 = "VK54ZXPO74ABCIRTIRKWM54ITGVLXTG5";
const GOOD_HASH = "11223344556677889900aabbccddeeff11223344";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const { token } of listSnapshots()) {
    purgeSnapshot(token);
  }
  await Promise.all(cleanups.splice(0).map(async (fn) => fn()));
});

interface Fixture {
  readonly app: LibraryApp;
  readonly dir: string;
  readonly tvRoot: string;
  readonly movieRoot: string;
  readonly removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[];
  readonly setDeleteError: (error: Error | null) => void;
  readonly addFile: (
    target: { readonly module: "tv" | "movies"; readonly itemId: number; readonly episodeIds?: readonly number[] },
    relative: string,
    opts?: { readonly downloadId?: number | null; readonly versionId?: number | null },
  ) => number;
  readonly addDownload: (
    target: {
      readonly itemId: number;
      readonly episodeId?: number | null;
      readonly usenet?: boolean;
      readonly status?: string;
    },
    releaseTitle: string,
    clientId: string,
  ) => number;
}

async function setup(
  options: { readonly indexerReleases?: readonly Record<string, unknown>[] } = {},
): Promise<Fixture> {
  const removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[] = [];
  let deleteError: Error | null = null;
  const app = await bootLibraryApp({
    modules: ["tv", "movies"],
    ...(options.indexerReleases === undefined ? {} : { releases: options.indexerReleases as never }),
  });
  cleanups.push(app.close);
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-part-replace-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const tvRoot = path.join(dir, "tv");
  const movieRoot = path.join(dir, "movies");
  mkdirSync(tvRoot, { recursive: true });
  mkdirSync(movieRoot, { recursive: true });
  const tvFolder = app.library.addRootFolder("tv", tvRoot);
  app.library.addRootFolder("movies", movieRoot);
  app.db.run("UPDATE items SET root_folder_id = ?", [tvFolder.id]);

  const torrentClient = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://qb.test",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const usenetClient = app.downloads.createDownloadClient({
    name: "SABnzbd",
    type: "sabnzbd",
    baseUrl: "http://sab.test",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  Object.assign(app.downloadsService, {
    deleteDownloads: async (
      ids: readonly number[],
      deleteFiles: boolean,
    ): Promise<readonly DeletedDownloadOutcome[]> => {
      await Promise.resolve();
      if (deleteError !== null) {
        throw deleteError;
      }
      removedDownloads.push({ ids: [...ids], deleteFiles });
      return ids.map((id) => {
        const row = app.downloads.findDownload(id);
        if (row !== null) {
          app.downloads.updateDownload(id, { status: "deleted" });
        }
        return { downloadId: id, releaseTitle: row?.releaseTitle ?? "", outcome: "done" };
      });
    },
  });

  const mediaFiles = createMediaFilesRepository(app.db);
  const addFile = (
    target: { readonly module: "tv" | "movies"; readonly itemId: number; readonly episodeIds?: readonly number[] },
    relative: string,
    opts: { readonly downloadId?: number | null; readonly versionId?: number | null } = {},
  ): number => {
    const root = target.module === "tv" ? tvRoot : movieRoot;
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "video");
    const created = mediaFiles.createMediaFile({
      itemId: target.itemId,
      path: full,
      relativePath: relative,
      size: 1000,
      quality: "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: opts.versionId ?? null,
    });
    for (const epId of target.episodeIds ?? []) {
      mediaFiles.linkEpisode({ mediaFileId: created.id, episodeId: epId });
    }
    return created.id;
  };
  const addDownload = (
    target: {
      readonly itemId: number;
      readonly episodeId?: number | null;
      readonly usenet?: boolean;
      readonly status?: string;
    },
    releaseTitle: string,
    clientId: string,
  ): number =>
    app.downloads.createDownload({
      itemId: target.itemId,
      episodeId: target.episodeId ?? null,
      indexerId: null,
      downloadClientId: target.usenet === true ? usenetClient.id : torrentClient.id,
      releaseTitle,
      clientId,
      category: "cat",
      size: 0,
      status: target.status ?? "imported",
    }).id;

  return {
    app,
    dir,
    tvRoot,
    movieRoot,
    removedDownloads,
    setDeleteError: (error) => {
      deleteError = error;
    },
    addFile,
    addDownload,
  };
}

describe("get another release, files deleted now (#168 Step 4)", () => {
  test("Rule 15: blocks torrent by title + normalized hash (rejects renamed same-hash release); Usenet is title-only", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Heat");
    const badTorrent = f.addDownload({ itemId: movieId }, "Heat.1995.1080p.BAD-GRP", BAD_BASE32);
    f.addFile({ module: "movies", itemId: movieId }, "Heat.mkv", { downloadId: badTorrent });

    const plan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    const res = await executePartRemoval(
      f.app,
      { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
      plan.signature,
    );
    expect(res.kind).toBe("deleted");
    const releases = createReleasesRepository(f.app.db);
    expect(releases.isBlocklisted("Heat.1995.1080p.BAD-GRP")).toBe(true);
    expect(releases.isBlocklisted("Completely.Different.Name", BAD_HASH)).toBe(true);

    // grabDecision.rank and grabDecision.plan reject the same hash under a different title.
    const grabDecision = createGrabDecision({
      db: f.app.db,
      library: f.app.library,
      releases: f.app.releases,
      downloads: f.app.downloads,
      indexers: f.app.indexers,
      seenReleases: createSeenReleases(f.app.db),
      settings: f.app.settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });
    const renamed = {
      title: "Heat.1995.1080p.BluRay.RENAMED",
      indexer: "Idx",
      guid: "g1",
      link: `magnet:?xt=urn:btih:${BAD_HASH}`,
      infohash: BAD_HASH,
      size: 1_000_000_000,
      seeders: 10,
      leechers: 2,
      peers: 12,
      category: null,
      publishDate: "2026-01-01T00:00:00Z",
    };
    const clean = {
      title: "Heat.1995.1080p.BluRay.GOOD",
      indexer: "Idx",
      guid: "g2",
      link: `magnet:?xt=urn:btih:${GOOD_HASH}`,
      infohash: GOOD_HASH,
      size: 1_000_000_000,
      seeders: 10,
      leechers: 2,
      peers: 12,
      category: null,
      publishDate: "2026-01-01T00:00:00Z",
    };
    const ranked = grabDecision.rank(movieId, [renamed, clean]);
    expect(ranked.find((entry) => entry.release.title.includes("RENAMED"))?.refusal).toBe("blocklisted");
    expect(ranked.find((entry) => entry.release.title.includes("GOOD"))?.accepted).toBe(true);

    const planned = grabDecision.plan("movies", [renamed]);
    expect(planned.grabs).toEqual([]);

    // Usenet release blocks title only (info_hash stays empty).
    const movie2 = f.app.addMovie("Alien");
    const nzbDl = f.addDownload({ itemId: movie2, usenet: true }, "Alien.1979.1080p.NZB", "nzb-job-123");
    f.addFile({ module: "movies", itemId: movie2 }, "Alien.mkv", { downloadId: nzbDl });
    const plan2 = planPartRemoval(f.app, {
      module: "movies",
      itemId: movie2,
      scope: { kind: "item" },
      after: "replace",
    });
    if (plan2 === null) {
      throw new Error("expected plan");
    }
    await executePartRemoval(
      f.app,
      { module: "movies", itemId: movie2, scope: { kind: "item" }, after: "replace" },
      plan2.signature,
    );
    const nzbBlock = f.app.db
      .query<{ info_hash: string }, []>("SELECT info_hash FROM blocklist WHERE release_title = 'Alien.1979.1080p.NZB'")
      .get();
    expect(nzbBlock?.info_hash).toBe("");
  });

  test("Rule 16, 20, 22, 23: switches off monitoring ON, shows Rule 20 copy, clears request on import, and restore undoes block + request + monitoring", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Show", false);
    const season1 = f.app.addSeason(showId, 1);
    f.app.library.updateSeasonMonitor(season1, false);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 }, { monitored: false });
    const badDl = f.addDownload({ itemId: showId, episodeId: ep1 }, "Show.S01E01.1080p.BAD", BAD_HASH);
    f.addFile({ module: "tv", itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { downloadId: badDl });

    const preExistingId = createReleasesRepository(f.app.db).addToBlocklist({
      itemId: showId,
      releaseTitle: "Earlier.Block",
      indexerId: null,
      reason: "manual",
    });

    // Default GET (after=stop) MUST already display Rule 20 warning, and after=replace MUST keep accurate stop copy.
    const defaultPage = await f.app.get(`/tv/${String(showId)}/files/delete?episode=${String(ep1)}`);
    expect(defaultPage.status).toBe(200);
    expect(defaultPage.html).toContain(
      "Monitoring is currently off and will be switched on so it can be searched for.",
    );
    expect(defaultPage.html).toContain("switches off 1 season and 1 episode");

    const page = await f.app.get(`/tv/${String(showId)}/files/delete?episode=${String(ep1)}&after=replace`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Monitoring is currently off and will be switched on so it can be searched for.");
    expect(page.html).toContain("switches off 1 season and 1 episode");
    expect(page.html).not.toContain("nothing is unmonitored");
    expect(page.html).toContain(">Get another release</button>");

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    const searchCalls: string[] = [];
    Object.assign(f.app.indexers, {
      search: async ({ query }: { readonly query: string }): Promise<readonly never[]> => {
        await Promise.resolve();
        searchCalls.push(query);
        return [];
      },
    });
    const postRes = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["episode", String(ep1)],
      ["after", "replace"],
      ["deleteNow", "true"],
      ["signature", plan.signature],
      ["intent", "confirm"],
      ["file", String(plan.files[0]?.id ?? 0)],
    ]);
    expect(postRes.status).toBe(303);
    expect(searchCalls.length).toBeGreaterThan(0);
    expect(f.app.library.findItemById(showId)?.monitor).toBe(true);
    expect(f.app.library.findEpisodesBySeries(showId).find((ep) => ep.id === ep1)?.monitored).toBe(true);

    const replacements = createReplacementRequestsRepository(f.app.db);
    expect(replacements.listForItem(showId)).toHaveLength(1);
    const recycledId = f.app.db.query<{ id: number }, []>("SELECT id FROM recycled LIMIT 1").get()?.id ?? 0;

    // Restoring from recycle puts monitoring back to off, lifts the new block (not pre-existing), and cancels the request.
    const restoreRes = await f.app.post(`/recycled/${String(recycledId)}/restore`, []);
    expect(restoreRes.status).toBe(303);
    expect(readFlash(restoreRes.headers.get("set-cookie"))?.message).toBe(
      'Put back 1 file of "Show". The torrent does not come back.',
    );
    expect(f.app.library.findItemById(showId)?.monitor).toBe(false);
    expect(f.app.library.findEpisodesBySeries(showId).find((ep) => ep.id === ep1)?.monitored).toBe(false);
    expect(replacements.listForItem(showId)).toHaveLength(0);
    const releases = createReleasesRepository(f.app.db);
    expect(releases.isBlocklisted("Show.S01E01.1080p.BAD", BAD_HASH)).toBe(false);
    expect(releases.isBlocklisted("Earlier.Block")).toBe(true);
    expect(preExistingId).toBeGreaterThan(0);

    // Concurrent episode monitor toggle invalidates planSignature (still excluding after).
    const beforeToggle = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "stop",
    });
    if (beforeToggle === null) {
      throw new Error("expected plan before toggle");
    }
    f.app.library.updateEpisodeMonitor(ep1, true);
    const staleOutcome = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep1 }, after: "replace" },
      beforeToggle.signature,
    );
    expect(staleOutcome.kind).toBe("changed");
    f.app.library.updateEpisodeMonitor(ep1, false);

    // Re-run replacement and verify importing a new episode clears the persisted open request (Rule 16).
    const plan2 = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
    });
    if (plan2 === null) {
      throw new Error("expected plan2");
    }
    await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep1 }, after: "replace" },
      plan2.signature,
    );
    expect(replacements.listForItem(showId)).toHaveLength(1);

    const newDl = f.addDownload(
      { itemId: showId, episodeId: ep1, status: "completed" },
      "Show.S01E01.1080p.GOOD",
      GOOD_HASH,
    );
    const src = path.join(f.dir, "good");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Show.S01E01.1080p.mkv"), "good-video");
    const pipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
    });
    await pipeline.importDownload(newDl, { sourcePath: src, mode: "copy" });
    expect(replacements.listForItem(showId)).toHaveLength(0);
  });

  test("Rule 21: blocklist insert failure aborts before deleting files, torrents, or searching; deleteDownloads throw rolls back blocks", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Heat");
    const dl = f.addDownload({ itemId: movieId }, "Heat.1995.1080p.BAD", BAD_HASH);
    const fileId = f.addFile({ module: "movies", itemId: movieId }, "Heat.mkv", { downloadId: dl });
    const plan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    if (plan === null) {
      throw new Error("expected plan");
    }

    const rule21Searches: string[] = [];
    Object.assign(f.app.indexers, {
      search: async ({ query }: { readonly query: string }): Promise<readonly never[]> => {
        await Promise.resolve();
        rule21Searches.push(query);
        return [];
      },
    });
    f.app.db.run(
      "CREATE TRIGGER fail_block BEFORE INSERT ON blocklist BEGIN SELECT RAISE(ABORT, 'block write failed'); END;",
    );
    const blockedRes = await f.app.post(`/movies/${String(movieId)}/files/delete`, [
      ["after", "replace"],
      ["deleteNow", "true"],
      ["signature", plan.signature],
      ["intent", "confirm"],
      ["file", String(fileId)],
    ]);
    expect(blockedRes.status).toBe(500);
    expect(rule21Searches).toEqual([]);
    expect(await blockedRes.text()).toContain(
      "The release could not be blocked. Nothing was deleted and nothing was searched for.",
    );
    expect(existsSync(path.join(f.movieRoot, "Heat.mkv"))).toBe(true);
    expect(f.removedDownloads).toEqual([]);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(movieId)).toHaveLength(0);
    expect(f.app.library.findItemById(movieId)?.monitor).toBe(true);

    // If block succeeds but deleteDownloads throws, both the recycled file and the new block row roll back.
    f.app.db.run("DROP TRIGGER fail_block;");
    f.setDeleteError(new Error("client boom"));
    await expect(
      executePartRemoval(
        f.app,
        { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
        plan.signature,
      ),
    ).rejects.toThrow("client boom");
    expect(existsSync(path.join(f.movieRoot, "Heat.mkv"))).toBe(true);
    expect(createReleasesRepository(f.app.db).isBlocklisted("Heat.1995.1080p.BAD", BAD_HASH)).toBe(false);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(movieId)).toHaveLength(0);
    expect(
      f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM history WHERE event_type = 'release_blocked'").get()
        ?.c,
    ).toBe(0);

    // Movie after=replace page keeps accurate "Do not get it again" copy, and resolveReplacementsForFiles keeps Main separate from 4K.
    const replaceMoviePage = await f.app.get(`/movies/${String(movieId)}/files/delete?after=replace`);
    expect(replaceMoviePage.html).toContain("switches off this movie and cancels any running download.");
    expect(replaceMoviePage.html).not.toContain("nothing is unmonitored");

    const v4k = createVersionsRepository(f.app.db).add({ itemId: movieId, name: "4K", qualityProfileId: null });
    const reqs = createReplacementRequestsRepository(f.app.db);
    reqs.add({ itemId: movieId, versionId: null });
    reqs.add({ itemId: movieId, versionId: v4k.id });
    expect(resolveReplacementsForFiles(f.app.db, { itemId: movieId, files: [{ episodeIds: [] }] }, v4k.id).count).toBe(
      1,
    );
    expect(reqs.listForItem(movieId).map((row) => row.versionId)).toEqual([null]);
  });

  test("Torznab releases with URL guid and magneturl (no infohash attr) are still blocked by hash", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Heat");
    createReleasesRepository(f.app.db).addToBlocklist({
      itemId: movieId,
      releaseTitle: "Heat.1995.1080p.BAD",
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>Heat.1995.1080p.BluRay.RENAMED-OTHER</title>
      <guid>https://tracker.test/details/12345</guid>
      <link>https://tracker.test/download/12345.torrent</link>
      <size>2000000000</size>
      <torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${BAD_BASE32}&amp;dn=Heat" />
      <torznab:attr name="seeders" value="25" />
    </item>
  </channel>
</rss>`;
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Tracker",
      url: "https://tracker.test/api",
      apiKey: "k",
      mediaScope: "movies",
      logger: createLogger({ level: "error", sink: discardLogLine }),
      settings: f.app.settings,
      fetch: Object.assign(
        async (): Promise<Response> => {
          await Promise.resolve();
          return new Response(xml, { status: 200 });
        },
        {
          preconnect: (): void => {
            /* unused in test */
          },
        },
      ),
    });
    const releases = await adapter.search({ query: "Heat", mediaType: "movies" });
    expect(releases).toHaveLength(1);
    expect(releases[0]?.infohash).toBe("https://tracker.test/details/12345");
    const grabDecision = createGrabDecision({
      db: f.app.db,
      library: f.app.library,
      releases: f.app.releases,
      downloads: f.app.downloads,
      indexers: f.app.indexers,
      seenReleases: createSeenReleases(f.app.db),
      settings: f.app.settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    });
    const ranked = grabDecision.rank(movieId, releases);
    expect(ranked[0]?.accepted).toBe(false);
    expect(ranked[0]?.refusal).toBe("blocklisted");
  });

  test("removeRows deletes a version's replacement request instead of reassigning it to Main, and blocklist undo keeps info_hash", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Dune");
    const v4k = createVersionsRepository(f.app.db).add({ itemId: movieId, name: "4K", qualityProfileId: null });
    const reqs = createReplacementRequestsRepository(f.app.db);
    reqs.add({ itemId: movieId, versionId: v4k.id });
    expect(removeRows(f.app.db, "item_versions", v4k.id)).not.toBeNull();
    expect(reqs.listForItem(movieId)).toEqual([]);

    const releases = createReleasesRepository(f.app.db);
    const blockId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: "Dune.2021.1080p.BAD",
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });
    const unblockedRes = await f.app.post(`/settings/blocklist/${String(blockId)}/remove`, []);
    expect(unblockedRes.status).toBe(303);
    const flash = readFlash(unblockedRes.headers.get("set-cookie"));
    expect(flash?.action?.href).toContain("/undo/");
    const undoRes = await f.app.post(flash?.action?.href ?? "/undo/missing", []);
    expect(undoRes.status).toBe(303);
    const restoredBlock = releases.listBlocklist().find((row) => row.release_title === "Dune.2021.1080p.BAD");
    expect(restoredBlock?.info_hash).toBe(BAD_HASH);

    // A second block entry sharing only the hash still marks the release as blocked on unblock.
    const dupId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: "Dune.2021.1080p.ALTNAME",
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });
    const removeDup = await f.app.post(`/settings/blocklist/${String(dupId)}/remove`, []);
    expect(readFlash(removeDup.headers.get("set-cookie"))?.message).toContain(
      "It is still blocked by another entry in this list.",
    );
  });

  test("replace keeps running downloads untouched, rolls back block on openRecycle failure, and guards restore against same-item SQLite id reuse", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Alien");
    const dlDone = f.addDownload({ itemId: movieId }, "Alien.1080p.BAD", BAD_HASH);
    f.addDownload({ itemId: movieId, status: "downloading" }, "Alien.2160p.RUNNING", GOOD_HASH);
    f.addFile({ module: "movies", itemId: movieId }, "Alien.mkv", { downloadId: dlDone });

    const replacePlan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    expect(replacePlan?.downloadsToRemove.map((row) => row.releaseTitle)).toEqual(["Alien.1080p.BAD"]);
    expect(replacePlan?.downloadsToKeep).toEqual([]);

    // If openRecycle throws (e.g. recycled table insert fails), the new blocklist row rolls back cleanly.
    f.app.db.run(
      "CREATE TRIGGER fail_recycle BEFORE INSERT ON recycled BEGIN SELECT RAISE(ABORT, 'recycle failed'); END;",
    );
    await expect(
      executePartRemoval(
        f.app,
        { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
        replacePlan?.signature ?? "",
      ),
    ).rejects.toThrow("recycle failed");
    expect(createReleasesRepository(f.app.db).isBlocklisted("Alien.1080p.BAD", BAD_HASH)).toBe(false);
    f.app.db.run("DROP TRIGGER fail_recycle;");

    // Same-item SQLite rowid reuse on blocklist & replacement_requests must not touch another episode's rows on restore.
    const showId = f.app.addSeries("Show");
    const s1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: s1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: s1, number: 2 });
    const dl1 = f.addDownload({ itemId: showId, episodeId: ep1 }, "Show.S01E01.BAD", BAD_HASH);
    f.addFile({ module: "tv", itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { downloadId: dl1 });
    const ep1Plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
    });
    const ep1Del = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep1 }, after: "replace" },
      ep1Plan?.signature ?? "",
    );
    expect(ep1Del.kind).toBe("deleted");
    if (ep1Del.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    const oldBlockId = ep1Del.blocklistIds[0] ?? 0;
    const oldReqId = ep1Del.replacementRequestIds[0] ?? 0;
    const releases = createReleasesRepository(f.app.db);
    const reqs = createReplacementRequestsRepository(f.app.db);
    releases.removeFromBlocklist(oldBlockId);
    reqs.remove(oldReqId);
    const ep2BlockId = releases.addToBlocklist({
      itemId: showId,
      releaseTitle: "Show.S01E02.UNRELATED",
      indexerId: null,
      infoHash: GOOD_HASH,
      reason: "Failed",
      createdAt: "2099-01-01T00:00:00.000Z",
    });
    const ep2ReqId = reqs.add({ itemId: showId, episodeId: ep2, createdAt: "2099-01-01T00:00:00.000Z" });
    expect(ep2BlockId).toBe(oldBlockId);
    expect(ep2ReqId).toBe(oldReqId);

    const restored = await f.app.post(`/recycled/${String(ep1Del.recycledId ?? 0)}/restore`, []);
    expect(restored.status).toBe(303);
    expect(releases.isBlocklisted("Show.S01E02.UNRELATED", GOOD_HASH)).toBe(true);
    expect(reqs.listForItem(showId).map((row) => row.episodeId)).toEqual([ep2]);
  });

  test("multi-version series replacement searches only ticked episode-version pairs and skips unlinked TV files", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Multi");
    const seasonId = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId, number: 2 });
    const vAlt = createVersionsRepository(f.app.db).add({
      itemId: showId,
      name: "Alt",
      qualityProfileId: null,
      mustHave: ["ALT"],
    });
    const fMainE1 = f.addFile({ module: "tv", itemId: showId, episodeIds: [ep1] }, "Multi/S01E01.Main.mkv");
    const fAltE2 = f.addFile({ module: "tv", itemId: showId, episodeIds: [ep2] }, "Multi/S01E02.Alt.mkv", {
      versionId: vAlt.id,
    });

    const indexer = f.app.indexers.add({
      name: "Idx",
      url: "https://idx.test/api",
      apiKey: "k",
      enabled: true,
      priority: 1,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    const searchedQueries: string[] = [];
    const catalog = [
      {
        title: "Multi.S01E01.1080p.BluRay-MAIN",
        indexer: "Idx",
        guid: "g-m1",
        link: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
        infohash: "1111111111111111111111111111111111111111",
        size: 1_000_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
      {
        title: "Multi.S01E01.1080p.BluRay-ALT",
        indexer: "Idx",
        guid: "g-a1",
        link: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
        infohash: "2222222222222222222222222222222222222222",
        size: 2_000_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
      {
        title: "Multi.S01E02.1080p.BluRay-ALT",
        indexer: "Idx",
        guid: "g-a2",
        link: "magnet:?xt=urn:btih:3333333333333333333333333333333333333333",
        infohash: "3333333333333333333333333333333333333333",
        size: 2_000_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
    ];
    Object.assign(f.app.indexers, {
      search: async ({ query }: { readonly query: string }): Promise<typeof catalog> => {
        await Promise.resolve();
        searchedQueries.push(query);
        return catalog;
      },
    });
    const grabbed: {
      readonly episodeId: number | null;
      readonly versionId: number | null;
      readonly releaseTitle: string;
    }[] = [];
    Object.assign(f.app.downloadsService, {
      grab: async (opts: {
        readonly itemId: number;
        readonly episodeId?: number | null;
        readonly versionId?: number | null;
        readonly releaseTitle: string;
      }): Promise<unknown> => {
        await Promise.resolve();
        grabbed.push({
          episodeId: opts.episodeId ?? null,
          versionId: opts.versionId ?? null,
          releaseTitle: opts.releaseTitle,
        });
        return f.app.downloads.createDownload({
          itemId: opts.itemId,
          episodeId: opts.episodeId ?? null,
          versionId: opts.versionId ?? null,
          indexerId: indexer.id,
          downloadClientId: f.app.downloads.listDownloadClients()[0]?.id ?? 1,
          releaseTitle: opts.releaseTitle,
          clientId: `grab-${opts.releaseTitle}`,
          category: "tv",
          size: 0,
          status: "downloading",
        });
      },
    });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId },
      selectedFileIds: [fMainE1, fAltE2],
      after: "replace",
    });
    const res = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["season", String(seasonId)],
      ["after", "replace"],
      ["deleteNow", "true"],
      ["signature", plan?.signature ?? ""],
      ["intent", "confirm"],
      ["file", String(fMainE1)],
      ["file", String(fAltE2)],
    ]);
    expect(res.status).toBe(303);
    // Must grab ONLY ticked (ep1, Main) and (ep2, Alt), never the unticked missing (ep1, Alt).
    expect(grabbed.map(({ episodeId, versionId }) => ({ episodeId, versionId }))).toEqual([
      { episodeId: ep1, versionId: null },
      { episodeId: ep2, versionId: vAlt.id },
    ]);

    // Unlinked TV file (no episode links) must not trigger any search even with an enabled indexer.
    searchedQueries.length = 0;
    const unlinkedShow = f.app.addSeries("Orphan");
    const unlinkedSeason = f.app.addSeason(unlinkedShow, 1);
    f.app.addEpisode({ seriesId: unlinkedShow, seasonId: unlinkedSeason, number: 1 });
    const fOrphan = f.addFile({ module: "tv", itemId: unlinkedShow }, "Orphan/extra.mkv");
    const orphanPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: unlinkedShow,
      scope: { kind: "item" },
      selectedFileIds: [fOrphan],
      after: "replace",
    });
    const orphanRes = await f.app.post(`/tv/${String(unlinkedShow)}/files/delete`, [
      ["after", "replace"],
      ["deleteNow", "true"],
      ["signature", orphanPlan?.signature ?? ""],
      ["intent", "confirm"],
      ["file", String(fOrphan)],
    ]);
    expect(orphanRes.status).toBe(303);
    expect(searchedQueries).toEqual([]);
  });

  test("manual search grab refuses a cached .torrent release whose infohash was blocked under another name", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Heat");
    const indexer = f.app.indexers.add({
      name: "TorrentIdx",
      url: "https://idx.test/api",
      apiKey: "k",
      enabled: true,
      priority: 1,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    const torrentLink = "https://idx.test/download/12345.torrent";
    const torrentTitle = "Heat.1995.1080p.BluRay.RENAMED-OTHER";
    Object.assign(f.app.indexers, {
      search: async () => {
        await Promise.resolve();
        return [
          {
            title: torrentTitle,
            indexer: "TorrentIdx",
            guid: "g-12345",
            link: torrentLink,
            infohash: BAD_HASH,
            size: 2_000_000_000,
            seeders: 20,
            leechers: 1,
            peers: 21,
            category: null,
            publishDate: "2026-01-01T00:00:00Z",
          },
        ];
      },
    });
    let grabCalls = 0;
    Object.assign(f.app.downloadsService, {
      grab: async () => {
        await Promise.resolve();
        grabCalls += 1;
        throw new Error("should not grab hash-blocked release");
      },
    });

    // Load Manual search first (caches release metadata including infohash).
    const searchPage = await f.app.get(`/movies/${String(movieId)}/search?query=Heat`);
    expect(searchPage.status).toBe(200);
    expect(searchPage.html).toContain(torrentTitle);

    // Block BAD_HASH under a different title after the search page loaded.
    createReleasesRepository(f.app.db).addToBlocklist({
      itemId: movieId,
      releaseTitle: "Heat.1995.1080p.BluRay.OLD-BAD",
      indexerId: indexer.id,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });

    const grabRes = await f.app.post("/movies/grab", [
      ["itemId", String(movieId)],
      ["title", torrentTitle],
      ["link", torrentLink],
      ["indexerId", String(indexer.id)],
      ["query", "Heat"],
    ]);
    expect(grabRes.status).toBe(409);
    expect(grabCalls).toBe(0);
  });

  test("concurrent import during replace preserves new file row (with and without rowid reuse), resolves inside import tx, and logs multi-episode block with null episodeId", async () => {
    // Case A: SQLite rowid reuse (single media_files row in DB) + atomic tx check on import.
    const fA = await setup();
    const movieA = fA.app.addMovie("Dune");
    const oldDlA = fA.addDownload({ itemId: movieA }, "Dune.1080p.OLD", BAD_HASH);
    const oldFileA = fA.addFile({ module: "movies", itemId: movieA }, "Dune/old.mkv", { downloadId: oldDlA });
    const newDlA = fA.addDownload({ itemId: movieA, status: "completed" }, "Dune.1080p.NEW", GOOD_HASH);
    const srcA = path.join(fA.dir, "srcA");
    mkdirSync(srcA, { recursive: true });
    writeFileSync(path.join(srcA, "Dune.2021.1080p.BluRay.mkv"), "new-bytes");
    const pipelineA = createImportPipeline({
      db: fA.app.db,
      downloads: fA.app.downloads,
      library: fA.app.library,
      settings: fA.app.settings,
    });
    const planA = planPartRemoval(fA.app, {
      module: "movies",
      itemId: movieA,
      scope: { kind: "item" },
      after: "replace",
    });
    let importedFileIdA = 0;
    Object.assign(fA.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        // Simulate concurrent import finishing while awaiting download client.
        const imported = await pipelineA.importDownload(newDlA, { sourcePath: srcA, mode: "copy" });
        importedFileIdA = imported.files[0]?.mediaFileId ?? 0;
        return ids.map((id) => ({ downloadId: id, releaseTitle: "Dune.1080p.OLD", outcome: "done" as const }));
      },
    });
    const delA = await executePartRemoval(
      fA.app,
      { module: "movies", itemId: movieA, scope: { kind: "item" }, after: "replace" },
      planA?.signature ?? "",
    );
    expect(delA.kind).toBe("deleted");
    // SQLite reused oldFileA's id, and the new file row must remain intact with zero stale replacement requests.
    expect(importedFileIdA).toBe(oldFileA);
    const liveA = createMediaFilesRepository(fA.app.db).findMediaFilesByItem(movieA);
    expect(liveA).toHaveLength(1);
    expect(liveA[0]?.sourceDownloadId).toBe(newDlA);
    expect(createReplacementRequestsRepository(fA.app.db).listForItem(movieA)).toEqual([]);

    // Case B: concurrent import without rowid reuse (another movie holds higher id) still skips stale replacement request.
    const fB = await setup();
    const movieB = fB.app.addMovie("Arrival");
    const otherMovie = fB.app.addMovie("Other");
    const oldDlB = fB.addDownload({ itemId: movieB }, "Arrival.1080p.OLD", BAD_HASH);
    const oldFileB = fB.addFile({ module: "movies", itemId: movieB }, "Arrival/old.mkv", { downloadId: oldDlB });
    fB.addFile({ module: "movies", itemId: otherMovie }, "Other/other.mkv");
    const newDlB = fB.addDownload({ itemId: movieB, status: "completed" }, "Arrival.1080p.NEW", GOOD_HASH);
    const srcB = path.join(fB.dir, "srcB");
    mkdirSync(srcB, { recursive: true });
    writeFileSync(path.join(srcB, "Arrival.2016.1080p.BluRay.mkv"), "new-bytes");
    const pipelineB = createImportPipeline({
      db: fB.app.db,
      downloads: fB.app.downloads,
      library: fB.app.library,
      settings: fB.app.settings,
    });
    const planB = planPartRemoval(fB.app, {
      module: "movies",
      itemId: movieB,
      scope: { kind: "item" },
      after: "replace",
    });
    let importedFileIdB = 0;
    Object.assign(fB.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        const imported = await pipelineB.importDownload(newDlB, { sourcePath: srcB, mode: "copy" });
        importedFileIdB = imported.files[0]?.mediaFileId ?? 0;
        return ids.map((id) => ({ downloadId: id, releaseTitle: "Arrival.1080p.OLD", outcome: "done" as const }));
      },
    });
    const delB = await executePartRemoval(
      fB.app,
      { module: "movies", itemId: movieB, scope: { kind: "item" }, after: "replace" },
      planB?.signature ?? "",
    );
    expect(delB.kind).toBe("deleted");
    expect(importedFileIdB).toBeGreaterThan(oldFileB);
    expect(createMediaFilesRepository(fB.app.db).findMediaFilesByItem(movieB)).toHaveLength(1);
    expect(createReplacementRequestsRepository(fB.app.db).listForItem(movieB)).toEqual([]);

    // Atomic resolution inside import tx: replacement_requests is cleared in the same transaction as markImported.
    const reqsB = createReplacementRequestsRepository(fB.app.db);
    reqsB.add({ itemId: otherMovie });
    const dlOther = fB.addDownload({ itemId: otherMovie, status: "completed" }, "Other.1080p.NEW", GOOD_HASH);
    const srcOther = path.join(fB.dir, "srcOther");
    mkdirSync(srcOther, { recursive: true });
    writeFileSync(path.join(srcOther, "Other.2020.1080p.BluRay.mkv"), "other-bytes");
    // Delete the file on disk before import only to force a clean import; verify request cleared inside store tx via trigger on history 'import'.
    fB.app.db.run(
      `CREATE TRIGGER check_resolved_in_tx AFTER INSERT ON history
       WHEN NEW.event_type = 'import' AND NEW.item_id = ${String(otherMovie)}
       BEGIN
         SELECT CASE WHEN (SELECT count(*) FROM replacement_requests WHERE item_id = ${String(otherMovie)}) != 0
           THEN RAISE(ABORT, 'replacement request not resolved inside import transaction') END;
       END;`,
    );
    await pipelineB.importDownload(dlOther, { sourcePath: srcOther, mode: "copy" });
    expect(reqsB.listForItem(otherMovie)).toEqual([]);

    // Multi-episode file replacement logs release_blocked with episode_id = null (not only the first episode).
    const showId = fB.app.addSeries("MultiEp");
    const seasonId = fB.app.addSeason(showId, 1);
    const ep1 = fB.app.addEpisode({ seriesId: showId, seasonId, number: 1 });
    const ep2 = fB.app.addEpisode({ seriesId: showId, seasonId, number: 2 });
    const multiDl = fB.addDownload({ itemId: showId }, "MultiEp.S01E01E02.BAD", BAD_HASH);
    fB.addFile({ module: "tv", itemId: showId, episodeIds: [ep1, ep2] }, "MultiEp/S01E01E02.mkv", {
      downloadId: multiDl,
    });
    const multiPlan = planPartRemoval(fB.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId },
      after: "replace",
    });
    Object.assign(fB.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        await Promise.resolve();
        return ids.map((id) => ({ downloadId: id, releaseTitle: "MultiEp.S01E01E02.BAD", outcome: "done" as const }));
      },
    });
    const multiDel = await executePartRemoval(
      fB.app,
      { module: "tv", itemId: showId, scope: { kind: "season", seasonId }, after: "replace" },
      multiPlan?.signature ?? "",
    );
    expect(multiDel.kind).toBe("deleted");
    const blockedHist = fB.app.db
      .query<{ episode_id: number | null }, [number]>(
        "SELECT episode_id FROM history WHERE item_id = ? AND event_type = 'release_blocked'",
      )
      .get(showId);
    expect(blockedHist).toEqual({ episode_id: null });
  });

  test("recycle-off concurrent import at the same path keeps the new file on disk without media.deleted, and planSignature catches unticked-file or episode-link changes", async () => {
    const f = await setup();
    f.app.settings.set("library.recycleDays", "0");
    const movieId = f.app.addMovie("Matrix");
    const oldDl = f.addDownload({ itemId: movieId }, "Matrix.2020.1080p.OLD", BAD_HASH);
    // Use the exact naming template destination path so the concurrent import writes to the same path.
    const sameRel = "Matrix (2020)/Matrix (2020) - 1080p BluRay.mkv";
    const sameFull = path.join(f.movieRoot, sameRel);
    f.addFile({ module: "movies", itemId: movieId }, sameRel, { downloadId: oldDl });
    const newDl = f.addDownload({ itemId: movieId, status: "completed" }, "Matrix.2020.1080p.NEW", GOOD_HASH);
    const src = path.join(f.dir, "srcMatrix");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Matrix.2020.1080p.BluRay.mkv"), "brand-new-bytes");
    const pipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
    });
    const plan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    const deletedEvents: unknown[] = [];
    Object.assign(f.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        const imported = await pipeline.importDownload(newDl, { sourcePath: src, mode: "copy" });
        expect(imported.files[0]?.path).toBe(sameFull);
        return ids.map((id) => ({ downloadId: id, releaseTitle: "Matrix.2020.1080p.OLD", outcome: "done" as const }));
      },
    });
    const del = await executePartRemoval(
      {
        ...f.app,
        publish: (name, payload) => {
          if (name === "media.deleted") {
            deletedEvents.push(payload);
          }
        },
      },
      { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
      plan?.signature ?? "",
    );
    expect(del.kind).toBe("deleted");
    expect(existsSync(sameFull)).toBe(true);
    expect(await Bun.file(sameFull).text()).toBe("brand-new-bytes");
    expect(deletedEvents).toEqual([]);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(movieId)).toEqual([]);

    // planSignature must invalidate if an unticked file in the same season disappears or a file's episode links change.
    const showId = f.app.addSeries("SigShow");
    const seasonId = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId, number: 2 });
    const f1 = f.addFile({ module: "tv", itemId: showId, episodeIds: [ep1] }, "SigShow/S01E01.mkv");
    const f2 = f.addFile({ module: "tv", itemId: showId, episodeIds: [ep2] }, "SigShow/S01E02.mkv");
    const partialPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId },
      selectedFileIds: [f1],
      after: "stop",
    });
    expect(partialPlan?.seasonsToUnmonitor).toEqual([]);

    // Deleting the unticked f2 turns partial removal into whole-season unmonitor -> must return changed.
    createMediaFilesRepository(f.app.db).deleteMediaFile(f2);
    const afterUntickedGone = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "season", seasonId }, selectedFileIds: [f1], after: "stop" },
      partialPlan?.signature ?? "",
    );
    expect(afterUntickedGone.kind).toBe("changed");

    // Re-plan on f1, then change f1's episode links -> must also return changed.
    const replanned = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId },
      selectedFileIds: [f1],
      after: "replace",
    });
    createMediaFilesRepository(f.app.db).linkEpisode({ mediaFileId: f1, episodeId: ep2 });
    const afterRelink = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "season", seasonId }, selectedFileIds: [f1], after: "replace" },
      replanned?.signature ?? "",
    );
    expect(afterRelink.kind).toBe("changed");
  });

  test("recycle-on concurrent import discards superseded recycled copies (full and partial) without offering untracked restores", async () => {
    // Full replacement while recycle is ON: no orphaned recycle batch or restorable file remains.
    const fFull = await setup();
    const movieId = fFull.app.addMovie("Interstellar");
    const oldDl = fFull.addDownload({ itemId: movieId }, "Interstellar.2014.1080p.OLD", BAD_HASH);
    fFull.addFile({ module: "movies", itemId: movieId }, "Interstellar/old.mkv", { downloadId: oldDl });
    const newDl = fFull.addDownload({ itemId: movieId, status: "completed" }, "Interstellar.2014.2160p.NEW", GOOD_HASH);
    const src = path.join(fFull.dir, "srcInterstellar");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Interstellar.2014.2160p.BluRay.mkv"), "new-4k-bytes");
    const pipeline = createImportPipeline({
      db: fFull.app.db,
      downloads: fFull.app.downloads,
      library: fFull.app.library,
      settings: fFull.app.settings,
    });
    const planFull = planPartRemoval(fFull.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    Object.assign(fFull.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        await pipeline.importDownload(newDl, { sourcePath: src, mode: "copy" });
        return ids.map((id) => ({
          downloadId: id,
          releaseTitle: "Interstellar.2014.1080p.OLD",
          outcome: "done" as const,
        }));
      },
    });
    const delFull = await executePartRemoval(
      fFull.app,
      { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
      planFull?.signature ?? "",
    );
    expect(delFull.kind).toBe("deleted");
    if (delFull.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(delFull.recycledId).toBeNull();
    expect(fFull.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(0);
    expect(fFull.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled_files").get()?.c).toBe(0);
    expect(existsSync(path.join(fFull.movieRoot, ".cevarr-recycled"))).toBe(false);
    expect(createMediaFilesRepository(fFull.app.db).findMediaFilesByItem(movieId)).toHaveLength(1);
    expect(createReplacementRequestsRepository(fFull.app.db).listForItem(movieId)).toEqual([]);

    // Partial replacement in a 2-episode season while recycle is ON: only the unchanged episode stays in recycle.
    const fPart = await setup();
    const showId = fPart.app.addSeries("PartialRace");
    const seasonId = fPart.app.addSeason(showId, 1);
    const ep1 = fPart.app.addEpisode({ seriesId: showId, seasonId, number: 1 });
    const ep2 = fPart.app.addEpisode({ seriesId: showId, seasonId, number: 2 });
    const packDl = fPart.addDownload({ itemId: showId }, "PartialRace.S01.1080p.OLD", BAD_HASH);
    const oldEp1Path = path.join(fPart.tvRoot, "PartialRace/S01E01-old.mkv");
    const oldEp2Path = path.join(fPart.tvRoot, "PartialRace/S01E02-old.mkv");
    fPart.addFile({ module: "tv", itemId: showId, episodeIds: [ep1] }, "PartialRace/S01E01-old.mkv", {
      downloadId: packDl,
    });
    fPart.addFile({ module: "tv", itemId: showId, episodeIds: [ep2] }, "PartialRace/S01E02-old.mkv", {
      downloadId: packDl,
    });
    const newEp1Dl = fPart.addDownload(
      { itemId: showId, episodeId: ep1, status: "completed" },
      "PartialRace.S01E01.2160p.NEW",
      GOOD_HASH,
    );
    const srcEp1 = path.join(fPart.dir, "srcEp1");
    mkdirSync(srcEp1, { recursive: true });
    writeFileSync(path.join(srcEp1, "PartialRace.S01E01.2160p.BluRay.mkv"), "new-ep1-bytes");
    const tvPipeline = createImportPipeline({
      db: fPart.app.db,
      downloads: fPart.app.downloads,
      library: fPart.app.library,
      settings: fPart.app.settings,
    });
    const planPart = planPartRemoval(fPart.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId },
      after: "replace",
    });
    Object.assign(fPart.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]) => {
        await tvPipeline.importDownload(newEp1Dl, { sourcePath: srcEp1, mode: "copy" });
        return ids.map((id) => ({
          downloadId: id,
          releaseTitle: "PartialRace.S01.1080p.OLD",
          outcome: "done" as const,
        }));
      },
    });
    const delPart = await executePartRemoval(
      fPart.app,
      { module: "tv", itemId: showId, scope: { kind: "season", seasonId }, after: "replace" },
      planPart?.signature ?? "",
    );
    expect(delPart.kind).toBe("deleted");
    if (delPart.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(delPart.recycledId).not.toBeNull();
    const waitingPaths = fPart.app.db
      .query<{ path: string }, [number]>("SELECT path FROM recycled_files WHERE recycled_id = ?")
      .all(delPart.recycledId ?? 0)
      .map((row) => row.path);
    expect(waitingPaths).toEqual([oldEp2Path]);

    // Putting back the batch restores only ep2 and never drops an untracked old ep1 file back on disk.
    const restoreRes = await fPart.app.post(`/recycled/${String(delPart.recycledId)}/restore`, []);
    expect(restoreRes.status).toBe(303);
    expect(existsSync(oldEp2Path)).toBe(true);
    expect(existsSync(oldEp1Path)).toBe(false);
    expect(createMediaFilesRepository(fPart.app.db).findMediaFilesByItem(showId)).toHaveLength(2);
  });

  test("recycle-on rollback discards concurrently imported files (same path and different path) without restoring untracked duplicates", async () => {
    // Case A: concurrent import writes to the exact same path, then deleteDownloads throws.
    const f = await setup();
    const movieId = f.app.addMovie("Memento");
    const oldDl = f.addDownload({ itemId: movieId }, "Memento.2020.1080p.OLD", BAD_HASH);
    const sameRel = "Memento (2020)/Memento (2020) - 1080p BluRay.mkv";
    const sameFull = path.join(f.movieRoot, sameRel);
    f.addFile({ module: "movies", itemId: movieId }, sameRel, { downloadId: oldDl });
    const newDl = f.addDownload({ itemId: movieId, status: "completed" }, "Memento.2020.1080p.NEW", GOOD_HASH);
    const src = path.join(f.dir, "srcMemento");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Memento.2020.1080p.BluRay.mkv"), "fresh-imported-bytes");
    const pipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
    });
    const plan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
    });
    Object.assign(f.app.downloadsService, {
      deleteDownloads: async () => {
        const imported = await pipeline.importDownload(newDl, { sourcePath: src, mode: "copy" });
        expect(imported.files[0]?.path).toBe(sameFull);
        throw new Error("download client exploded");
      },
    });

    await expect(
      executePartRemoval(
        f.app,
        { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace" },
        plan?.signature ?? "",
      ),
    ).rejects.toThrow("download client exploded");

    // The newly imported file survives untouched, superseded recycled rows are discarded, and blocks roll back.
    expect(existsSync(sameFull)).toBe(true);
    expect(await Bun.file(sameFull).text()).toBe("fresh-imported-bytes");
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(0);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled_files").get()?.c).toBe(0);
    expect(existsSync(path.join(f.movieRoot, ".cevarr-recycled"))).toBe(false);
    expect(createReleasesRepository(f.app.db).isBlocklisted("Memento.2020.1080p.OLD", BAD_HASH)).toBe(false);

    // Case B: concurrent upgrade writes to a DIFFERENT path (2160p replacing 1080p), then deleteDownloads throws.
    const fDiff = await setup();
    const movieDiff = fDiff.app.addMovie("Inception");
    const oldDlDiff = fDiff.addDownload({ itemId: movieDiff }, "Inception.2010.1080p.OLD", BAD_HASH);
    const oldPathDiff = path.join(fDiff.movieRoot, "Inception/Inception.1080p.old.mkv");
    fDiff.addFile({ module: "movies", itemId: movieDiff }, "Inception/Inception.1080p.old.mkv", {
      downloadId: oldDlDiff,
    });
    const newDlDiff = fDiff.addDownload(
      { itemId: movieDiff, status: "completed" },
      "Inception.2010.2160p.NEW",
      GOOD_HASH,
    );
    const srcDiff = path.join(fDiff.dir, "srcInception");
    mkdirSync(srcDiff, { recursive: true });
    writeFileSync(path.join(srcDiff, "Inception.2010.2160p.BluRay.mkv"), "upgrade-4k-bytes");
    const pipelineDiff = createImportPipeline({
      db: fDiff.app.db,
      downloads: fDiff.app.downloads,
      library: fDiff.app.library,
      settings: fDiff.app.settings,
    });
    const planDiff = planPartRemoval(fDiff.app, {
      module: "movies",
      itemId: movieDiff,
      scope: { kind: "item" },
      after: "replace",
    });
    let newPathDiff = "";
    Object.assign(fDiff.app.downloadsService, {
      deleteDownloads: async () => {
        const imported = await pipelineDiff.importDownload(newDlDiff, { sourcePath: srcDiff, mode: "copy" });
        newPathDiff = imported.files[0]?.path ?? "";
        expect(newPathDiff).not.toBe(oldPathDiff);
        throw new Error("download client exploded");
      },
    });

    await expect(
      executePartRemoval(
        fDiff.app,
        { module: "movies", itemId: movieDiff, scope: { kind: "item" }, after: "replace" },
        planDiff?.signature ?? "",
      ),
    ).rejects.toThrow("download client exploded");

    // Old 1080p file must NOT reappear beside the new 2160p file, and no empty recycle batch remains.
    expect(existsSync(oldPathDiff)).toBe(false);
    expect(existsSync(newPathDiff)).toBe(true);
    expect(await Bun.file(newPathDiff).text()).toBe("upgrade-4k-bytes");
    expect(createMediaFilesRepository(fDiff.app.db).findMediaFilesByItem(movieDiff)).toHaveLength(1);
    expect(fDiff.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(0);
    expect(fDiff.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled_files").get()?.c).toBe(0);
    expect(existsSync(path.join(fDiff.movieRoot, ".cevarr-recycled"))).toBe(false);
    expect(createReleasesRepository(fDiff.app.db).isBlocklisted("Inception.2010.1080p.OLD", BAD_HASH)).toBe(false);
  });

  test("Recently deleted keeps Block again visible when only a title-only or hash-only blocklist entry remains, and blocklist drops invalid magnet hashes", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Prestige");
    const releases = createReleasesRepository(f.app.db);

    // Invalid magnet btih passed to addToBlocklist must not be persisted as info_hash.
    const invalidId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: "Prestige.2006.INVALID",
      indexerId: null,
      infoHash: "magnet:?xt=urn:btih:notavalidhash",
      reason: "Test",
    });
    expect(releases.listBlocklist().find((row) => row.id === invalidId)?.info_hash).toBe("");
    releases.removeFromBlocklist(invalidId);

    // Case 1: earlier title-only row remains after unblocking a hash-bearing row -> Block again stays visible.
    const title = "Prestige.2006.1080p.TITLE-AND-HASH";
    releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: title,
      indexerId: null,
      infoHash: "",
      reason: "Earlier title-only block",
    });
    const hashRowId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: title,
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });
    const removeHashRes = await f.app.post(`/settings/blocklist/${String(hashRowId)}/remove`, []);
    expect(removeHashRes.status).toBe(303);
    const hashUndoHref = readFlash(removeHashRes.headers.get("set-cookie"))?.action?.href ?? "";
    expect(hashUndoHref).toContain("/undo/");

    const recentlyAfterHash = await f.app.get("/recently-deleted");
    expect(recentlyAfterHash.html).toContain(title);
    expect(recentlyAfterHash.html).toContain(hashUndoHref);

    // Clicking Block again restores the hash-bearing row and consumes the snapshot cleanly.
    const restoreHashRes = await f.app.post(hashUndoHref, []);
    expect(restoreHashRes.status).toBe(303);
    expect(releases.isBlocklistCovered(title, BAD_HASH)).toBe(true);

    // Case 2: only the hash remains under a different title -> Block again also stays visible.
    const altTitle = "Prestige.2006.1080p.RENAMED-SAME-HASH";
    const altRowId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: altTitle,
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Replaced",
    });
    const removeAltRes = await f.app.post(`/settings/blocklist/${String(altRowId)}/remove`, []);
    const altUndoHref = readFlash(removeAltRes.headers.get("set-cookie"))?.action?.href ?? "";
    const recentlyAfterAlt = await f.app.get("/recently-deleted");
    expect(recentlyAfterAlt.html).toContain(altTitle);
    expect(recentlyAfterAlt.html).toContain(altUndoHref);
    await f.app.post(altUndoHref, []);

    // Case 3: when another entry already covers both title and hash, Recently deleted hides Block again.
    const dupRowId = releases.addToBlocklist({
      itemId: movieId,
      releaseTitle: altTitle,
      indexerId: null,
      infoHash: BAD_HASH,
      reason: "Duplicate",
    });
    const removeDupRes = await f.app.post(`/settings/blocklist/${String(dupRowId)}/remove`, []);
    const dupUndoHref = readFlash(removeDupRes.headers.get("set-cookie"))?.action?.href ?? "";
    const recentlyAfterDup = await f.app.get("/recently-deleted");
    expect(recentlyAfterDup.html).not.toContain(dupUndoHref);
  });

  test("unlinked series files do not switch monitoring on for an unmonitored series or version", async () => {
    const f = await setup();
    const showId = f.app.addSeries("UnlinkedShow", false);
    const versions = createVersionsRepository(f.app.db);
    const v4k = versions.add({ itemId: showId, name: "4K", qualityProfileId: null });
    versions.update(v4k.id, { monitor: false });
    const extraDl = f.addDownload({ itemId: showId }, "UnlinkedShow.Extra.2160p.BAD", BAD_HASH);
    f.addFile({ module: "tv", itemId: showId }, "UnlinkedShow/Extras/BehindTheScenes.mkv", {
      downloadId: extraDl,
      versionId: v4k.id,
    });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "item" },
      after: "replace",
    });
    expect(plan).not.toBeNull();
    expect(plan?.monitorItem).toBe(false);
    expect(plan?.episodesToMonitor).toEqual([]);
    expect(plan?.versionsToMonitor).toEqual([]);
    expect(plan?.replacementScopes).toEqual([]);
    expect(plan?.releasesToBlock).toHaveLength(1);

    const page = await f.app.get(`/tv/${String(showId)}/files/delete?after=replace`);
    expect(page.status).toBe(200);
    expect(page.html).not.toContain("Monitoring is currently off and will be switched on");

    const del = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "item" }, after: "replace" },
      plan?.signature ?? "",
    );
    expect(del.kind).toBe("deleted");
    expect(f.app.library.findItemById(showId)?.monitor).toBe(false);
    expect(versions.byId(v4k.id)?.monitor).toBe(false);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toEqual([]);
    expect(createReleasesRepository(f.app.db).isBlocklisted("UnlinkedShow.Extra.2160p.BAD", BAD_HASH)).toBe(true);
  });

  test("single-episode replacement catches sibling episode monitoring changes on a multi-episode file", async () => {
    const f = await setup();
    const showId = f.app.addSeries("MultiEpShow");
    const s1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: s1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: s1, number: 2 });
    const multiDl = f.addDownload({ itemId: showId }, "MultiEpShow.S01E01E02.1080p.BAD", BAD_HASH);
    f.addFile({ module: "tv", itemId: showId, episodeIds: [ep1, ep2] }, "MultiEpShow/Season 1/S01E01E02.mkv", {
      downloadId: multiDl,
    });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
      deleteNow: false,
    });
    expect(plan).not.toBeNull();

    // Toggling sibling ep2 between preview and confirm must invalidate the signature.
    f.app.library.updateEpisodeMonitor(ep2, false);
    const outcome = await executePartRemoval(
      f.app,
      {
        module: "tv",
        itemId: showId,
        scope: { kind: "episode", episodeId: ep1 },
        after: "replace",
        deleteNow: false,
      },
      plan?.signature ?? "",
    );
    expect(outcome.kind).toBe("changed");
    expect(f.app.library.findEpisodesBySeries(showId).find((ep) => ep.id === ep2)?.monitored).toBe(false);
  });
});
