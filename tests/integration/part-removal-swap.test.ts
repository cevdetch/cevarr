import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createGrabDecision,
  createImportPipeline,
  createLogger,
  createMediaFilesRepository,
  createSeenReleases,
  createWanted,
} from "../../src/core";
import { createBooksRepository } from "../../src/core/books/repository";
import { grabIfStillWanted } from "../../src/core/downloads/automatic-grab";
import type { DeletedDownloadOutcome } from "../../src/core/downloads/service";
import type { ImportFs } from "../../src/core/import/executor";
import { executePartRemoval } from "../../src/core/library/part-removal";
import { planPartRemoval } from "../../src/core/library/part-removal-plan";
import { createVersionsRepository } from "../../src/core/library/versions";
import { createReplacementRequestsRepository } from "../../src/core/releases/replacement-requests";
import { listSnapshots, purgeSnapshot } from "../../src/core/undo";
import { readFlash } from "../../src/ui/flash";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const BAD_HASH = "deadbeef00112233445566778899aabbccddeeff";
const GOOD_HASH = "00112233445566778899aabbccddeeffdeadbeef";

function realFs(onCopy: () => void): ImportFs {
  return {
    stat: statSync,
    copyFile: async (srcPath: string, destPath: string): Promise<void> => {
      onCopy();
      await copyFile(srcPath, destPath);
    },
    link: linkSync,
    rename: renameSync,
    unlink: unlinkSync,
    rm: rmSync,
    mkdir: (dirPath: string, options?: { readonly recursive?: boolean }): void => {
      mkdirSync(dirPath, options);
    },
  };
}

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
  readonly clientId: number;
  readonly removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[];
  readonly addFile: (
    target: { readonly itemId: number; readonly episodeIds?: readonly number[] },
    relative: string,
    opts?: { readonly downloadId?: number | null; readonly quality?: string },
  ) => number;
  readonly addDownload: (
    target: { readonly itemId: number; readonly episodeId?: number | null; readonly status?: string },
    releaseTitle: string,
    clientId: string,
  ) => number;
  readonly makePipeline: () => ReturnType<typeof createImportPipeline>;
  readonly makeGrabDecision: () => ReturnType<typeof createGrabDecision>;
}

async function setup(): Promise<Fixture> {
  const removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[] = [];
  const app = await bootLibraryApp({ modules: ["tv", "movies"] });
  cleanups.push(app.close);
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-part-swap-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const tvRoot = path.join(dir, "tv");
  mkdirSync(tvRoot, { recursive: true });
  const tvFolder = app.library.addRootFolder("tv", tvRoot);
  const client = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://qb.test",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  app.indexers.add({
    name: "Idx",
    url: "http://idx.test",
    apiKey: "k",
    enabled: true,
    priority: 1,
    mediaScope: "both",
    rateLimitMs: 0,
    protocol: "torrent",
  });

  const removeDownloads = async (
    ids: readonly number[],
    deleteFiles: boolean,
  ): Promise<readonly DeletedDownloadOutcome[]> => {
    await Promise.resolve();
    removedDownloads.push({ ids: [...ids], deleteFiles });
    return ids.map((id) => {
      const row = app.downloads.findDownload(id);
      if (row !== null) {
        app.downloads.updateDownload(id, { status: "deleted" });
      }
      return { downloadId: id, releaseTitle: row?.releaseTitle ?? "", outcome: "done" };
    });
  };
  Object.assign(app.downloadsService, { deleteDownloads: removeDownloads });

  const mediaFiles = createMediaFilesRepository(app.db);
  const addFile = (
    target: { readonly itemId: number; readonly episodeIds?: readonly number[] },
    relative: string,
    opts: { readonly downloadId?: number | null; readonly quality?: string } = {},
  ): number => {
    app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [tvFolder.id, target.itemId]);
    const full = path.join(tvRoot, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "original-1080p");
    const created = mediaFiles.createMediaFile({
      itemId: target.itemId,
      path: full,
      relativePath: relative,
      size: 5000,
      quality: opts.quality ?? "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: null,
    });
    for (const epId of target.episodeIds ?? []) {
      mediaFiles.linkEpisode({ mediaFileId: created.id, episodeId: epId });
    }
    return created.id;
  };
  const addDownload = (
    target: { readonly itemId: number; readonly episodeId?: number | null; readonly status?: string },
    releaseTitle: string,
    clientId: string,
  ): number =>
    app.downloads.createDownload({
      itemId: target.itemId,
      episodeId: target.episodeId ?? null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle,
      clientId,
      category: "tv",
      size: 0,
      status: target.status ?? "imported",
    }).id;

  return {
    app,
    dir,
    tvRoot,
    clientId: client.id,
    removedDownloads,
    addFile,
    addDownload,
    makePipeline: () =>
      createImportPipeline({
        db: app.db,
        downloads: app.downloads,
        library: app.library,
        settings: app.settings,
        removeDownloads,
      }),
    makeGrabDecision: () =>
      createGrabDecision({
        db: app.db,
        library: app.library,
        releases: app.releases,
        downloads: app.downloads,
        indexers: app.indexers,
        seenReleases: createSeenReleases(app.db),
        settings: app.settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
      }),
  };
}

describe("get another release keeping files until import (#168 Step 5)", () => {
  test("Rule 17 & 18: keeps file & torrent, keeps wanted/missing unchanged, grabs lower-quality profile-passing release, shows status & Cancel", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Show");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const badDl = f.addDownload({ itemId: showId, episodeId: ep1 }, "Show.S01E01.1080p.BluRay.BAD", BAD_HASH);
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { downloadId: badDl });

    const preview = await f.app.get(`/tv/${String(showId)}/files/delete?episode=${String(ep1)}&after=replace`);
    expect(preview.status).toBe(200);
    expect(preview.html).toContain("The files stay until it is imported.");
    expect(preview.html).toContain("Kept for now");
    expect(preview.html).not.toContain('name="deleteNow" value="true" checked');

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
      deleteNow: false,
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    // Switching keep-files plan to deleteNow=true without previewing returns 409 so torrents are shown first.
    const mismatch = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["episode", String(ep1)],
      ["after", "replace"],
      ["deleteNow", "true"],
      ["signature", plan.signature],
      ["intent", "confirm"],
      ["file", String(plan.files[0]?.id ?? 0)],
    ]);
    expect(mismatch.status).toBe(409);
    expect(existsSync(path.join(f.tvRoot, "Show/S01E01.mkv"))).toBe(true);
    expect(f.removedDownloads).toEqual([]);

    const post = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["episode", String(ep1)],
      ["after", "replace"],
      ["signature", plan.signature],
      ["intent", "confirm"],
      ["file", String(plan.files[0]?.id ?? 0)],
    ]);
    expect(post.status).toBe(303);
    expect(readFlash(post.headers.get("set-cookie"))?.message).toContain("Current files stay until it is imported.");
    expect(existsSync(path.join(f.tvRoot, "Show/S01E01.mkv"))).toBe(true);
    expect(f.removedDownloads).toEqual([]);

    const wanted = createWanted({ db: f.app.db, settings: f.app.settings });
    expect(wanted.missing("tv")).toHaveLength(0);
    expect(wanted.standings([showId]).get(showId)?.status).toBe("available");
    expect(wanted.standings([showId]).get(showId)?.missing).toBe(0);

    // Lower-quality 720p passes profile and is planned even though 1080p BluRay is on disk; renamed bad hash is blocked.
    const grab = f.makeGrabDecision().plan("tv", [
      {
        title: "Show.S01E01.1080p.BluRay.RENAMED",
        indexer: "Idx",
        guid: "g1",
        link: `magnet:?xt=urn:btih:${BAD_HASH}`,
        infohash: BAD_HASH,
        size: 1_000_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
      {
        title: "Show.S01E01.720p.WEB-DL.GOOD",
        indexer: "Idx",
        guid: "g2",
        link: `magnet:?xt=urn:btih:${GOOD_HASH}`,
        infohash: GOOD_HASH,
        size: 500_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(grab.grabs).toHaveLength(1);
    expect(grab.grabs[0]?.release.title).toBe("Show.S01E01.720p.WEB-DL.GOOD");
    expect(grab.grabs[0]?.target.replacement).toBe(true);

    // Title page shows "Looking for another release", then "Another release is downloading" while in flight.
    const waitingPage = await f.app.get(`/tv/${String(showId)}`);
    expect(waitingPage.html).toContain("Looking for another release");
    expect(waitingPage.html).toContain("Cancel");

    f.addDownload({ itemId: showId, episodeId: ep1, status: "downloading" }, "Show.S01E01.720p.WEB-DL.GOOD", GOOD_HASH);
    const downloadingPage = await f.app.get(`/tv/${String(showId)}`);
    expect(downloadingPage.html).toContain("Another release is downloading");
    expect(wanted.targets(showId)).toEqual([]);

    // Cancel removes only the matching item's open request and keeps the bad release blocked.
    const reqId = createReplacementRequestsRepository(f.app.db).listForItem(showId)[0]?.id ?? 0;
    const otherMovie = f.app.addMovie("Other");
    await f.app.post(`/movies/${String(otherMovie)}/replacements/${String(reqId)}/cancel`, []);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(1);

    const cancel = await f.app.post(`/tv/${String(showId)}/replacements/${String(reqId)}/cancel`, []);
    expect(cancel.status).toBe(303);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(0);
    expect(f.app.releases.isBlocklisted("Show.S01E01.1080p.BluRay.BAD", BAD_HASH)).toBe(true);
    const afterCancel = await f.app.get(`/tv/${String(showId)}`);
    expect(afterCancel.html).not.toContain("Looking for another release");
  });

  test("Rule 19: import swaps a worse file for an open request, recycles the old file, and removes a season pack only after its last file goes", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Show");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const packId = f.addDownload({ itemId: showId }, "Show.S01.1080p.BluRay.PACK", BAD_HASH);
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { downloadId: packId });
    f.addFile({ itemId: showId, episodeIds: [ep2] }, "Show/S01E02.mkv", { downloadId: packId });

    // Replace S01E01 (keep files) with a lower-quality 720p release; pack MUST stay because S01E02 remains.
    const plan1 = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
      deleteNow: false,
    });
    if (plan1 === null) {
      throw new Error("expected plan1");
    }
    const req1 = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep1 }, after: "replace", deleteNow: false },
      plan1.signature,
    );
    expect(req1.kind).toBe("replaced");

    const dl1 = f.addDownload(
      { itemId: showId, episodeId: ep1, status: "completed" },
      "Show.S01E01.720p.WEB-DL.GOOD1",
      GOOD_HASH,
    );
    const src1 = path.join(f.dir, "ep1");
    mkdirSync(src1, { recursive: true });
    writeFileSync(path.join(src1, "Show.S01E01.720p.WEB-DL.mkv"), "new-720p-ep1");
    const pipeline = f.makePipeline();
    await pipeline.importDownload(dl1, { sourcePath: src1, mode: "copy" });

    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(0);
    expect(f.removedDownloads).toEqual([]);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(1);

    // Replace S01E02 (last remaining file from the pack); now the pack torrent MUST be removed.
    const plan2 = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep2 },
      after: "replace",
      deleteNow: false,
    });
    if (plan2 === null) {
      throw new Error("expected plan2");
    }
    await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep2 }, after: "replace", deleteNow: false },
      plan2.signature,
    );
    const dl2 = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "Show.S01E02.720p.WEB-DL.GOOD2",
      "22334455667788990011aabbccddeeff22334455",
    );
    const src2 = path.join(f.dir, "ep2");
    mkdirSync(src2, { recursive: true });
    writeFileSync(path.join(src2, "Show.S01E02.720p.WEB-DL.mkv"), "new-720p-ep2");
    await pipeline.importDownload(dl2, { sourcePath: src2, mode: "copy" });

    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(0);
    expect(f.removedDownloads).toEqual([{ ids: [packId], deleteFiles: true }]);
  });

  test("Rule 17 per-placement guard: importing a 720p pack swaps only the episode with an open request and leaves better sibling intact", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Show");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { quality: "1080p BluRay" });
    f.addFile({ itemId: showId, episodeIds: [ep2] }, "Show/S01E02.mkv", { quality: "1080p BluRay" });

    // Open replacement request ONLY for ep2.
    createReplacementRequestsRepository(f.app.db).add({ itemId: showId, episodeId: ep2 });
    const packDl = f.addDownload(
      { itemId: showId, status: "completed" },
      "Show.S01.720p.WEB-DL.PACK",
      "33445566778899001122aabbccddeeff33445566",
    );
    const src = path.join(f.dir, "pack720");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Show.S01E01.720p.WEB-DL.mkv"), "downgraded-ep1");
    writeFileSync(path.join(src, "Show.S01E02.720p.WEB-DL.mkv"), "swapped-ep2");

    const imported = await f.makePipeline().importDownload(packDl, { sourcePath: src, mode: "copy" });
    expect(imported.leftOut).toBe(1);
    expect(imported.files.flatMap((file) => file.episodeIds)).toEqual([ep2]);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(0);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM media_files").get()?.c).toBe(2);
    expect(
      f.app.db
        .query<{ quality: string }, [number]>(
          "SELECT quality FROM media_files WHERE item_id = ? AND relative_path LIKE '%S01E01%'",
        )
        .get(showId)?.quality,
    ).toBe("1080p BluRay");
  });

  test("Rule 21: keep-files mode aborts with no request, monitoring change, or search when blocklist insert fails", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Show", false);
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 }, { monitored: false });
    const badDl = f.addDownload({ itemId: showId, episodeId: ep1 }, "Show.S01E01.1080p.BAD", BAD_HASH);
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "Show/S01E01.mkv", { downloadId: badDl });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      after: "replace",
      deleteNow: false,
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    f.app.db.run(
      "CREATE TRIGGER fail_block BEFORE INSERT ON blocklist BEGIN SELECT RAISE(ABORT, 'block write failed'); END;",
    );
    const res = await executePartRemoval(
      f.app,
      { module: "tv", itemId: showId, scope: { kind: "episode", episodeId: ep1 }, after: "replace", deleteNow: false },
      plan.signature,
    );
    expect(res.kind).toBe("blockFailed");
    expect(f.app.library.findItemById(showId)?.monitor).toBe(false);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(0);
    expect(existsSync(path.join(f.tvRoot, "Show/S01E01.mkv"))).toBe(true);
  });

  test("unmonitored episode, unmonitored version, and paused series skip replacement targets; cancelling blocks in-flight downgrade", async () => {
    const f = await setup();
    const showId = f.app.addSeries("Guarded");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 }, { monitored: false });
    const versions = createVersionsRepository(f.app.db);
    const v4k = versions.add({ itemId: showId, name: "4K", qualityProfileId: null });
    versions.update(v4k.id, { monitor: false });
    const origDl = f.addDownload({ itemId: showId, episodeId: ep1 }, "Guarded.S01E01.1080p.BluRay.ORIG", BAD_HASH);
    const origPath = path.join(f.tvRoot, "Guarded/S01E01.mkv");
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "Guarded/S01E01.mkv", {
      downloadId: origDl,
      quality: "1080p BluRay",
    });
    const reqs = createReplacementRequestsRepository(f.app.db);
    reqs.add({ itemId: showId, episodeId: ep1, versionId: null });
    reqs.add({ itemId: showId, episodeId: ep2, versionId: null });
    reqs.add({ itemId: showId, episodeId: ep1, versionId: v4k.id });

    // Multi-version notice includes both episode code and version name.
    const page = await f.app.get(`/tv/${String(showId)}`);
    expect(page.html).toContain("S01E01 · 4K");

    const wanted = createWanted({ db: f.app.db, settings: f.app.settings });
    // Only monitored ep1 in monitored Main version is returned (ep2 unmonitored, 4K unmonitored).
    expect(wanted.targets(showId)).toEqual([
      { itemId: showId, episodeId: ep1, versionId: null, upgradeFrom: null, languageFrom: null, replacement: true },
    ]);

    // Adding an unplaced file (names no known episode) pauses the series so no replacement target is grabbed.
    const unplacedId = f.addFile({ itemId: showId }, "Guarded/random-unplaced.mkv");
    expect(wanted.targets(showId)).toEqual([]);

    // Remove the unplaced file and verify automatic grab does NOT set replaceBetter: true.
    createMediaFilesRepository(f.app.db).deleteMediaFile(unplacedId);

    const grabCalls: Parameters<typeof f.app.downloadsService.grab>[0][] = [];
    Object.assign(f.app.downloadsService, {
      grab: async (input: Parameters<typeof f.app.downloadsService.grab>[0]) => {
        await Promise.resolve();
        grabCalls.push(input);
        return f.app.downloads.createDownload({
          itemId: input.itemId,
          episodeId: input.episodeId ?? null,
          indexerId: input.indexerId ?? null,
          downloadClientId: f.clientId,
          releaseTitle: input.releaseTitle,
          clientId: GOOD_HASH,
          category: "tv",
          size: 0,
          status: "completed",
          versionId: input.versionId ?? null,
          replaceBetter: input.replaceBetter ?? false,
        });
      },
    });
    const grabDecision = f.makeGrabDecision();
    const planned = grabDecision.plan("tv", [
      {
        title: "Guarded.S01E01.720p.WEB-DL.LOWER",
        indexer: "Idx",
        guid: "g-low",
        link: `magnet:?xt=urn:btih:${GOOD_HASH}`,
        infohash: GOOD_HASH,
        size: 500_000_000,
        seeders: 10,
        leechers: 1,
        peers: 11,
        category: null,
        publishDate: "2026-01-01T00:00:00Z",
      },
    ]);
    const [plannedGrab] = planned.grabs;
    expect(plannedGrab).toBeDefined();
    if (plannedGrab === undefined) {
      throw new Error("expected planned grab");
    }
    const grabbed = await grabIfStillWanted({ grabDecision, downloadsService: f.app.downloadsService }, plannedGrab);
    expect(grabbed).not.toBeNull();
    expect(grabCalls[0]?.replaceBetter).toBeUndefined();

    // Admin cancels the replacement request while the 720p download is in flight; import must keep the better 1080p file.
    const openEp1 = reqs.listForItem(showId).find((row) => row.episodeId === ep1 && row.versionId === null);
    reqs.remove(openEp1?.id ?? 0);
    const lowerDl = f.app.downloads.listDownloadsByItem(showId).find((d) => d.releaseTitle.includes("720p"));
    const srcLower = path.join(f.dir, "lower720");
    mkdirSync(srcLower, { recursive: true });
    writeFileSync(path.join(srcLower, "Guarded.S01E01.720p.WEB-DL.mkv"), "downgraded-bytes");
    await expect(
      f.makePipeline().importDownload(lowerDl?.id ?? 0, { sourcePath: srcLower, mode: "copy" }),
    ).rejects.toThrow("What is on disk is better");
    expect(existsSync(origPath)).toBe(true);
    expect(f.removedDownloads).toEqual([]);
  });

  test("mixed pack leaves unrelated seeding torrents intact, multi-episode downgrade requires all episodes requested, and default page submits keep-files without 409", async () => {
    const f = await setup();
    const showId = f.app.addSeries("MixedShow");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const seedA = f.addDownload({ itemId: showId, episodeId: ep1 }, "MixedShow.S01E01.720p.SEED-A", BAD_HASH);
    const badB = f.addDownload(
      { itemId: showId, episodeId: ep2 },
      "MixedShow.S01E02.1080p.BAD-B",
      "44556677889900112233aabbccddeeff44556677",
    );
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "MixedShow/S01E01.mkv", {
      downloadId: seedA,
      quality: "720p WEB-DL",
    });
    f.addFile({ itemId: showId, episodeIds: [ep2] }, "MixedShow/S01E02.mkv", {
      downloadId: badB,
      quality: "1080p BluRay",
    });

    // Default Delete files page (after=stop) must show keep-files copy for "Get another release" and submit directly without 409.
    const defaultPage = await f.app.get(`/tv/${String(showId)}/files/delete?episode=${String(ep2)}`);
    expect(defaultPage.status).toBe(200);
    expect(defaultPage.html).toContain("The files stay until it is imported.");
    expect(defaultPage.html).not.toContain("deletes the ticked files now");
    const sigMatch = /name="signature" value="(?<sig>[^"]+)"/u.exec(defaultPage.html);
    const fileMatch = /name="file" value="(?<id>\d+)"/u.exec(defaultPage.html);
    const directKeepPost = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["episode", String(ep2)],
      ["after", "replace"],
      ["signature", sigMatch?.groups?.sig ?? ""],
      ["intent", "confirm"],
      ["file", fileMatch?.groups?.id ?? ""],
    ]);
    expect(directKeepPost.status).toBe(303);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(1);

    // Mixed season pack upgrades ep1 (normal upgrade from seedA) and swaps ep2 (open request on badB).
    // Only badB must be deleted; seedA must remain untouched.
    const mixedDl = f.addDownload(
      { itemId: showId, status: "completed" },
      "MixedShow.S01.1080p.BluRay.PACK",
      GOOD_HASH,
    );
    const srcMixed = path.join(f.dir, "mixedPack");
    mkdirSync(srcMixed, { recursive: true });
    writeFileSync(path.join(srcMixed, "MixedShow.S01E01.1080p.BluRay.mkv"), "ep1-upgrade");
    writeFileSync(path.join(srcMixed, "MixedShow.S01E02.1080p.BluRay.mkv"), "ep2-swap");
    await f.makePipeline().importDownload(mixedDl, { sourcePath: srcMixed, mode: "copy" });
    expect(f.removedDownloads).toEqual([{ ids: [badB], deleteFiles: true }]);

    // Multi-episode 720p file covering both ep1 and ep2 must NOT downgrade ep1 when only ep2 has a request.
    const reqs = createReplacementRequestsRepository(f.app.db);
    reqs.add({ itemId: showId, episodeId: ep2 });
    const multiDl = f.addDownload(
      { itemId: showId, status: "completed" },
      "MixedShow.S01E01E02.720p.WEB-DL",
      "55667788990011223344aabbccddeeff55667788",
    );
    const srcMulti = path.join(f.dir, "multi720");
    mkdirSync(srcMulti, { recursive: true });
    writeFileSync(path.join(srcMulti, "MixedShow.S01E01E02.720p.WEB-DL.mkv"), "multi-720p");
    await expect(f.makePipeline().importDownload(multiDl, { sourcePath: srcMulti, mode: "copy" })).rejects.toThrow(
      "What is on disk is better",
    );

    // Once BOTH ep1 and ep2 have open replacement requests, the 720p multi-episode file is allowed.
    reqs.add({ itemId: showId, episodeId: ep1 });
    const multiDl2 = f.addDownload(
      { itemId: showId, status: "completed" },
      "MixedShow.S01E01E02.720p.WEB-DL.V2",
      "66778899001122334455aabbccddeeff66778899",
    );
    const allowedMulti = await f.makePipeline().importDownload(multiDl2, { sourcePath: srcMulti, mode: "copy" });
    expect(allowedMulti.leftOut).toBe(0);
    expect(allowedMulti.files).toHaveLength(1);
    expect(reqs.listForItem(showId)).toEqual([]);
  });

  test("item-level keep-files swap works for movies and book cancel redirects to the book page", async () => {
    const f = await setup();
    const movieRoot = path.join(f.dir, "movies");
    mkdirSync(movieRoot, { recursive: true });
    const movieFolder = f.app.library.addRootFolder("movies", movieRoot);
    const movieId = f.app.addMovie("Dune");
    f.app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [movieFolder.id, movieId]);
    const oldDl = f.addDownload({ itemId: movieId }, "Dune.2020.1080p.BluRay.BAD", BAD_HASH);
    const oldPath = path.join(movieRoot, "Dune (2020)/Dune.1080p.mkv");
    mkdirSync(path.dirname(oldPath), { recursive: true });
    writeFileSync(oldPath, "old-1080p-movie");
    createMediaFilesRepository(f.app.db).createMediaFile({
      itemId: movieId,
      path: oldPath,
      relativePath: "Dune (2020)/Dune.1080p.mkv",
      size: 5000,
      quality: "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: oldDl,
      versionId: null,
    });

    const plan = planPartRemoval(f.app, {
      module: "movies",
      itemId: movieId,
      scope: { kind: "item" },
      after: "replace",
      deleteNow: false,
    });
    const replaced = await executePartRemoval(
      f.app,
      { module: "movies", itemId: movieId, scope: { kind: "item" }, after: "replace", deleteNow: false },
      plan?.signature ?? "",
    );
    expect(replaced.kind).toBe("replaced");

    const moviePage = await f.app.get(`/movies/${String(movieId)}`);
    expect(moviePage.html).toContain("Looking for another release");

    const lowerDl = f.addDownload({ itemId: movieId, status: "completed" }, "Dune.2020.720p.WEB-DL.GOOD", GOOD_HASH);
    const srcMovie = path.join(f.dir, "movie720");
    mkdirSync(srcMovie, { recursive: true });
    writeFileSync(path.join(srcMovie, "Dune.2020.720p.WEB-DL.mkv"), "new-720p-movie");
    const imported = await f.makePipeline().importDownload(lowerDl, { sourcePath: srcMovie, mode: "copy" });
    expect(imported.leftOut).toBe(0);
    expect(imported.files).toHaveLength(1);
    expect(createReplacementRequestsRepository(f.app.db).listForItem(movieId)).toEqual([]);
    expect(f.removedDownloads).toEqual([{ ids: [oldDl], deleteFiles: true }]);

    // Book format page shows replacement notice and Cancel redirects back to /books/:bookId.
    const bookApp = await bootLibraryApp({ modules: ["books"] });
    cleanups.push(bookApp.close);
    const books = createBooksRepository(bookApp.db);
    const author = books.addAuthor({
      provider: "openlibrary",
      providerId: "OL1A",
      name: "Isaac Asimov",
      sortName: "Asimov, Isaac",
      aliases: [],
      otherIds: [],
      follow: "none",
    });
    const book = books.addBook({
      authorId: author.id,
      provider: "openlibrary",
      providerId: "OL1W",
      otherIds: [],
      title: "Foundation",
      subtitle: "",
      titles: [{ title: "Foundation", language: "en" }],
      authorCredit: "Isaac Asimov",
      authors: [{ name: "Isaac Asimov", aliases: [] }],
      language: "en",
      originalLanguage: "en",
      firstPublished: 1951,
      seriesName: null,
      seriesPosition: null,
      overview: "",
      coverId: null,
    });
    const ebookItem = bookApp.library.upsertItem({
      module: "ebooks",
      type: "ebook",
      title: "Foundation",
      sortTitle: "foundation",
      year: 1951,
      overview: "",
      posterPath: "",
      provider: "book",
      providerId: `${String(book.id)}:ebook`,
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });
    books.addFormat({ itemId: ebookItem.id, bookId: book.id, format: "ebook" });
    const reqId = createReplacementRequestsRepository(bookApp.db).add({ itemId: ebookItem.id }) ?? 0;

    const bookPage = await bookApp.get(`/books/${String(book.id)}`);
    expect(bookPage.status).toBe(200);
    expect(bookPage.html).toContain("Looking for another release");
    expect(bookPage.html).toContain(`/ebooks/${String(ebookItem.id)}/replacements/${String(reqId)}/cancel`);

    const cancelBook = await bookApp.post(`/ebooks/${String(ebookItem.id)}/replacements/${String(reqId)}/cancel`, []);
    expect(cancelBook.status).toBe(303);
    expect(cancelBook.headers.get("location")).toBe(`/books/${String(book.id)}`);
    expect(createReplacementRequestsRepository(bookApp.db).listForItem(ebookItem.id)).toEqual([]);
  });

  test("stop clears open replacement requests, cancelling mid-copy aborts before overwriting better files, and keep-files submits from default page with running downloads", async () => {
    const f = await setup();
    const showId = f.app.addSeries("RaceShow");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const versions = createVersionsRepository(f.app.db);
    const v4k = versions.add({ itemId: showId, name: "4K", qualityProfileId: null });
    const fMain = f.addFile({ itemId: showId, episodeIds: [ep1] }, "RaceShow/S01E01-main.mkv", {
      quality: "1080p BluRay",
    });
    const f4kPath = path.join(f.tvRoot, "RaceShow/S01E01-4k.mkv");
    writeFileSync(f4kPath, "original-4k");
    const f4k = createMediaFilesRepository(f.app.db).createMediaFile({
      itemId: showId,
      path: f4kPath,
      relativePath: "RaceShow/S01E01-4k.mkv",
      size: 5000,
      quality: "2160p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: null,
      versionId: v4k.id,
    }).id;
    createMediaFilesRepository(f.app.db).linkEpisode({ mediaFileId: f4k, episodeId: ep1 });

    // 1. Default page with a running download still lets keep-files submit directly without a false 409.
    f.addDownload({ itemId: showId, episodeId: ep1, status: "downloading" }, "RaceShow.S01E01.INFLIGHT", GOOD_HASH);
    const defaultPage = await f.app.get(`/tv/${String(showId)}/files/delete?episode=${String(ep1)}`);
    expect(defaultPage.status).toBe(200);
    const sigMatch = /name="signature" value="(?<sig>[^"]+)"/u.exec(defaultPage.html);
    const directKeepRes = await f.app.post(`/tv/${String(showId)}/files/delete`, [
      ["episode", String(ep1)],
      ["after", "replace"],
      ["signature", sigMatch?.groups?.sig ?? ""],
      ["intent", "confirm"],
      ["file", String(fMain)],
      ["file", String(f4k)],
    ]);
    expect(directKeepRes.status).toBe(303);
    const reqs = createReplacementRequestsRepository(f.app.db);
    expect(reqs.listForItem(showId)).toHaveLength(2);

    // 2. "Do not get it again" clears matching open replacement requests (version-scoped when another version remains,
    //    then full episode when unmonitored), and restoring from recycle does not revive replacement targeting.
    const stopMainPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      selectedFileIds: [fMain],
      after: "stop",
    });
    const stopMain = await executePartRemoval(
      f.app,
      {
        module: "tv",
        itemId: showId,
        scope: { kind: "episode", episodeId: ep1 },
        selectedFileIds: [fMain],
        after: "stop",
      },
      stopMainPlan?.signature ?? "",
    );
    expect(stopMain.kind).toBe("deleted");
    expect(reqs.listForItem(showId).map((row) => row.versionId)).toEqual([v4k.id]);

    const stop4kPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "episode", episodeId: ep1 },
      selectedFileIds: [f4k],
      after: "stop",
    });
    const stop4k = await executePartRemoval(
      f.app,
      {
        module: "tv",
        itemId: showId,
        scope: { kind: "episode", episodeId: ep1 },
        selectedFileIds: [f4k],
        after: "stop",
      },
      stop4kPlan?.signature ?? "",
    );
    expect(stop4k.kind).toBe("deleted");
    expect(reqs.listForItem(showId)).toEqual([]);
    const showAfterStop = await f.app.get(`/tv/${String(showId)}`);
    expect(showAfterStop.html).not.toContain("Looking for another release");
    if (stop4k.kind === "deleted" && stop4k.recycledId !== null) {
      await f.app.post(`/recycled/${String(stop4k.recycledId)}/restore`, []);
    }
    const wanted = createWanted({ db: f.app.db, settings: f.app.settings });
    expect(wanted.targets(showId).some((target) => target.replacement === true)).toBe(false);

    // 3. Cancelling an open replacement request during await stagePlan (fs.copyFile) aborts before overwriting better file.
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const ep2Path = path.join(f.tvRoot, "RaceShow/S01E02.mkv");
    f.addFile({ itemId: showId, episodeIds: [ep2] }, "RaceShow/S01E02.mkv", { quality: "1080p BluRay" });
    const reqEp2 = reqs.add({ itemId: showId, episodeId: ep2 }) ?? 0;
    const dl720 = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "RaceShow.S01E02.720p.WEB-DL.MIDCANCEL",
      "77889900112233445566aabbccddeeff77889900",
    );
    const src720 = path.join(f.dir, "midcancel720");
    mkdirSync(src720, { recursive: true });
    writeFileSync(path.join(src720, "RaceShow.S01E02.720p.WEB-DL.mkv"), "downgraded-mid-copy");
    const racingPipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
      fs: realFs(() => {
        // Simulate admin clicking Cancel while large file copy is in flight.
        reqs.remove(reqEp2);
      }),
    });
    await expect(racingPipeline.importDownload(dl720, { sourcePath: src720, mode: "copy" })).rejects.toThrow(
      "What is on disk is better",
    );
    expect(existsSync(ep2Path)).toBe(true);
    expect(await Bun.file(ep2Path).text()).toBe("original-1080p");
  });

  test("swapping a multi-episode file keeps it after the first episode and recycles it with its torrent after the last", async () => {
    const f = await setup();
    const showId = f.app.addSeries("TwoParter");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const multiTorrent = f.addDownload({ itemId: showId }, "TwoParter.S01E01E02.1080p.BluRay.BAD", BAD_HASH);
    const oldMultiPath = path.join(f.tvRoot, "TwoParter/TwoParter.S01E01E02.mkv");
    f.addFile({ itemId: showId, episodeIds: [ep1, ep2] }, "TwoParter/TwoParter.S01E01E02.mkv", {
      downloadId: multiTorrent,
      quality: "1080p BluRay",
    });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: showId,
      scope: { kind: "season", seasonId: season1 },
      after: "replace",
      deleteNow: false,
    });
    const outcome = await executePartRemoval(
      f.app,
      {
        module: "tv",
        itemId: showId,
        scope: { kind: "season", seasonId: season1 },
        after: "replace",
        deleteNow: false,
      },
      plan?.signature ?? "",
    );
    expect(outcome.kind).toBe("replaced");
    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toHaveLength(2);

    // Import 1: S01E01 (720p) arrives first -> old multi-episode file and its torrent MUST stay because ep2 is still needed.
    const dl1 = f.addDownload(
      { itemId: showId, episodeId: ep1, status: "completed" },
      "TwoParter.S01E01.720p.WEB-DL.GOOD1",
      GOOD_HASH,
    );
    const src1 = path.join(f.dir, "two1");
    mkdirSync(src1, { recursive: true });
    writeFileSync(path.join(src1, "TwoParter.S01E01.720p.WEB-DL.mkv"), "new-ep1");
    const pipeline = f.makePipeline();
    await pipeline.importDownload(dl1, { sourcePath: src1, mode: "copy" });

    expect(existsSync(oldMultiPath)).toBe(true);
    expect(f.removedDownloads).toEqual([]);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(0);

    // Import 2: S01E02 (720p) arrives -> every episode of the old multi-episode file is now covered,
    // so the old file goes to recycle and its torrent is removed.
    const dl2 = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "TwoParter.S01E02.720p.WEB-DL.GOOD2",
      "88990011223344556677aabbccddeeff88990011",
    );
    const src2 = path.join(f.dir, "two2");
    mkdirSync(src2, { recursive: true });
    writeFileSync(path.join(src2, "TwoParter.S01E02.720p.WEB-DL.mkv"), "new-ep2");
    await pipeline.importDownload(dl2, { sourcePath: src2, mode: "copy" });

    expect(createReplacementRequestsRepository(f.app.db).listForItem(showId)).toEqual([]);
    expect(existsSync(oldMultiPath)).toBe(false);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(1);
    expect(f.removedDownloads).toEqual([{ ids: [multiTorrent], deleteFiles: true }]);
  });

  test("mid-copy sibling delete/relink preserves needed files, and single-linked multi-episode swaps remove their torrent", async () => {
    // 1. Mid-copy sibling deletion: deleting S01E01.mkv while S01E02.mkv is copying must keep S01E01E02.mkv alive.
    const f = await setup();
    const showId = f.app.addSeries("MidCopyShow");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const ep1Path = path.join(f.tvRoot, "MidCopyShow/MidCopyShow.S01E01.mkv");
    const multiPath = path.join(f.tvRoot, "MidCopyShow/MidCopyShow.S01E01E02.mkv");
    const ep1FileId = f.addFile({ itemId: showId, episodeIds: [ep1] }, "MidCopyShow/MidCopyShow.S01E01.mkv", {
      quality: "720p WEB-DL",
    });
    f.addFile({ itemId: showId, episodeIds: [ep1, ep2] }, "MidCopyShow/MidCopyShow.S01E01E02.mkv", {
      quality: "1080p BluRay",
    });
    const reqs = createReplacementRequestsRepository(f.app.db);
    reqs.add({ itemId: showId, episodeId: ep2 });

    const dl2 = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "MidCopyShow.S01E02.720p.WEB-DL.GOOD",
      GOOD_HASH,
    );
    const src2 = path.join(f.dir, "midcopy2");
    mkdirSync(src2, { recursive: true });
    writeFileSync(path.join(src2, "MidCopyShow.S01E02.720p.WEB-DL.mkv"), "new-ep2");
    const mediaFiles = createMediaFilesRepository(f.app.db);
    const pipeline1 = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
      fs: realFs(() => {
        mediaFiles.deleteMediaFile(ep1FileId);
        rmSync(ep1Path, { force: true });
      }),
    });
    await pipeline1.importDownload(dl2, { sourcePath: src2, mode: "copy" });
    // Because ep1's sibling vanished mid-copy, S01E01E02.mkv must remain on disk and in DB to preserve ep1.
    expect(existsSync(multiPath)).toBe(true);
    expect(mediaFiles.findMediaFilesByItem(showId).some((row) => row.path === multiPath)).toBe(true);

    // 2. Mid-copy relink: linking ep2 onto an existing file at the exact destination path during copy stops overwrite.
    const showRelink = f.app.addSeries("RelinkShow");
    const relinkSeason = f.app.addSeason(showRelink, 1);
    const rEp1 = f.app.addEpisode({ seriesId: showRelink, seasonId: relinkSeason, number: 1 });
    const rEp2 = f.app.addEpisode({ seriesId: showRelink, seasonId: relinkSeason, number: 2 });
    const sameRel = "RelinkShow/Season 1/RelinkShow - S01E01 - Episode 1.mkv";
    const sameFull = path.join(f.tvRoot, sameRel);
    const rFileId = f.addFile({ itemId: showRelink, episodeIds: [rEp1] }, sameRel, { quality: "720p WEB-DL" });
    const rDl = f.addDownload(
      { itemId: showRelink, episodeId: rEp1, status: "completed" },
      "RelinkShow.S01E01.1080p.BluRay.UP",
      "99001122334455667788aabbccddeeff99001122",
    );
    const srcRelink = path.join(f.dir, "srcRelink");
    mkdirSync(srcRelink, { recursive: true });
    writeFileSync(path.join(srcRelink, "RelinkShow.S01E01.1080p.BluRay.mkv"), "incoming-ep1");
    const pipelineRelink = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
      fs: realFs(() => {
        mediaFiles.linkEpisode({ mediaFileId: rFileId, episodeId: rEp2 });
      }),
    });
    await expect(pipelineRelink.importDownload(rDl, { sourcePath: srcRelink, mode: "copy" })).rejects.toThrow(
      "holds a file this import does not replace",
    );
    expect(await Bun.file(sameFull).text()).toBe("original-1080p");

    // 3. Single-linked multi-episode file (only ep1 in episode_files, filename names S01E01E02):
    //    swapping ep1 then ep2 must recycle the file AND remove its old torrent.
    const showSingle = f.app.addSeries("SingleLinked");
    const sSeason = f.app.addSeason(showSingle, 1);
    const sEp1 = f.app.addEpisode({ seriesId: showSingle, seasonId: sSeason, number: 1 });
    const sEp2 = f.app.addEpisode({ seriesId: showSingle, seasonId: sSeason, number: 2 });
    const sTorrent = f.addDownload({ itemId: showSingle }, "SingleLinked.S01E01E02.1080p.BAD", BAD_HASH);
    const sMultiPath = path.join(f.tvRoot, "SingleLinked/SingleLinked.S01E01E02.mkv");
    f.addFile({ itemId: showSingle, episodeIds: [sEp1] }, "SingleLinked/SingleLinked.S01E01E02.mkv", {
      downloadId: sTorrent,
      quality: "1080p BluRay",
    });
    reqs.add({ itemId: showSingle, episodeId: sEp1 });
    reqs.add({ itemId: showSingle, episodeId: sEp2 });

    const sDl1 = f.addDownload(
      { itemId: showSingle, episodeId: sEp1, status: "completed" },
      "SingleLinked.S01E01.720p.WEB-DL",
      "aa00112233445566778899bbccddeeffaa001122",
    );
    const sSrc1 = path.join(f.dir, "single1");
    mkdirSync(sSrc1, { recursive: true });
    writeFileSync(path.join(sSrc1, "SingleLinked.S01E01.720p.WEB-DL.mkv"), "s-ep1");
    const sPipeline = f.makePipeline();
    await sPipeline.importDownload(sDl1, { sourcePath: sSrc1, mode: "copy" });
    expect(existsSync(sMultiPath)).toBe(true);
    expect(f.removedDownloads).toEqual([]);

    const sDl2 = f.addDownload(
      { itemId: showSingle, episodeId: sEp2, status: "completed" },
      "SingleLinked.S01E02.720p.WEB-DL",
      "bb00112233445566778899aaccddff00bb001122",
    );
    const sSrc2 = path.join(f.dir, "single2");
    mkdirSync(sSrc2, { recursive: true });
    writeFileSync(path.join(sSrc2, "SingleLinked.S01E02.720p.WEB-DL.mkv"), "s-ep2");
    await sPipeline.importDownload(sDl2, { sourcePath: sSrc2, mode: "copy" });

    expect(reqs.listForItem(showSingle)).toEqual([]);
    expect(existsSync(sMultiPath)).toBe(false);
    expect(f.removedDownloads).toEqual([{ ids: [sTorrent], deleteFiles: true }]);
  });

  test("single-linked multi-episode file refuses lower-quality ep2 without a request and aborts if cancelled mid-copy", async () => {
    const f = await setup();
    const showId = f.app.addSeries("SingleLinkGuard");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const multiPath = path.join(f.tvRoot, "SingleLinkGuard/SingleLinkGuard.S01E01E02.mkv");
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "SingleLinkGuard/SingleLinkGuard.S01E01.mkv", {
      quality: "720p WEB-DL",
    });
    // Linked only to ep1 in episode_files, while filename names both S01E01E02.
    f.addFile({ itemId: showId, episodeIds: [ep1] }, "SingleLinkGuard/SingleLinkGuard.S01E01E02.mkv", {
      quality: "1080p BluRay",
    });

    const src = path.join(f.dir, "single-guard-ep2");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "SingleLinkGuard.S01E02.720p.WEB-DL.mkv"), "worse-ep2");

    // 1. Without an open replacement request, 720p ep2 must not silently downgrade the 1080p multi-episode file.
    const dlNoReq = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "SingleLinkGuard.S01E02.720p.WEB-DL.NOREQ",
      "cc00112233445566778899aabbccddeeffcc0011",
    );
    await expect(f.makePipeline().importDownload(dlNoReq, { sourcePath: src, mode: "copy" })).rejects.toThrow(
      "What is on disk is better",
    );
    expect(existsSync(multiPath)).toBe(true);

    // 2. With an open request cancelled mid-copy, the downgrade must abort before replacing the 1080p file.
    const reqs = createReplacementRequestsRepository(f.app.db);
    const reqId = reqs.add({ itemId: showId, episodeId: ep2 });
    expect(reqId).not.toBeNull();
    const dlCancel = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "SingleLinkGuard.S01E02.720p.WEB-DL.CANCEL",
      "dd00112233445566778899aabbccddeeffdd0011",
    );
    const cancelPipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
      fs: realFs(() => {
        if (reqId !== null) {
          reqs.remove(reqId);
        }
      }),
    });
    await expect(cancelPipeline.importDownload(dlCancel, { sourcePath: src, mode: "copy" })).rejects.toThrow(
      "What is on disk is better",
    );
    expect(existsSync(multiPath)).toBe(true);
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(showId)
        .some((row) => row.path === multiPath),
    ).toBe(true);
  });

  test("adding a sibling episode mid-copy does not let a lower-quality import silently downgrade a multi-episode file", async () => {
    const f = await setup();
    const showId = f.app.addSeries("MidAddGuard");
    const season1 = f.app.addSeason(showId, 1);
    const ep1 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
    const ep2 = f.app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
    const multiPath = path.join(f.tvRoot, "MidAddGuard/MidAddGuard.S01E01E02.mkv");
    f.addFile({ itemId: showId, episodeIds: [ep1, ep2] }, "MidAddGuard/MidAddGuard.S01E01E02.mkv", {
      quality: "1080p BluRay",
    });

    const dlEp2 = f.addDownload(
      { itemId: showId, episodeId: ep2, status: "completed" },
      "MidAddGuard.S01E02.720p.WEB-DL.MIDADD",
      "ee00112233445566778899aabbccddeeff001122",
    );
    const src = path.join(f.dir, "mid-add-ep2");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "MidAddGuard.S01E02.720p.WEB-DL.mkv"), "worse-ep2");

    // No ep1 sibling exists when worsePlacements() runs; it appears mid-copy (e.g. recycle restore or library scan).
    const pipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
      fs: realFs(() => {
        f.addFile({ itemId: showId, episodeIds: [ep1] }, "MidAddGuard/MidAddGuard.S01E01.mkv", {
          quality: "720p WEB-DL",
        });
      }),
    });
    await pipeline.importDownload(dlEp2, { sourcePath: src, mode: "copy" });

    // The 1080p multi-episode file was never quality-checked for replacement and must stay untouched.
    expect(existsSync(multiPath)).toBe(true);
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(showId)
        .some((row) => row.path === multiPath),
    ).toBe(true);
  });
});
