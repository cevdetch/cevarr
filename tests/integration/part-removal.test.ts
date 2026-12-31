import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeletedDownloadOutcome } from "../../src/core/downloads/service";
import { executePartRemoval } from "../../src/core/library/part-removal";
import { skippedDeletedEpisodes } from "../../src/core/library/part-removal-history";
import { planPartRemoval } from "../../src/core/library/part-removal-plan";
import { createVersionsRepository } from "../../src/core/library/versions";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createImportPipeline } from "../../src/core/import/service";
import { readFlash } from "../../src/ui/flash";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (fn) => fn()));
});

interface Fixture {
  readonly app: LibraryApp;
  readonly dir: string;
  readonly root: string;
  readonly showId: number;
  readonly season1: number;
  readonly season2: number;
  readonly ep1: number;
  readonly ep2: number;
  readonly ep3: number;
  readonly clientId: number;
  readonly removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[];
  readonly events: { readonly name: string; readonly payload: unknown }[];
  readonly writeFile: (relative: string, bytes?: string) => string;
  readonly addFile: (
    relative: string,
    episodeIds: readonly number[],
    opts?: { readonly downloadId?: number | null; readonly versionId?: number | null; readonly quality?: string },
  ) => number;
  readonly addDownload: (
    releaseTitle: string,
    status: string,
    opts?: { readonly episodeId?: number | null; readonly enabled?: boolean },
  ) => number;
  readonly setClientOutcome: (outcome: DeletedDownloadOutcome["outcome"]) => void;
  readonly setDeleteError: (error: Error | null) => void;
  readonly setBeforeDelete: (hook: (() => void) | null) => void;
}

async function setup(
  options: { readonly recycleDays?: string; readonly modules?: readonly string[] } = {},
): Promise<Fixture> {
  const removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[] = [];
  const events: { readonly name: string; readonly payload: unknown }[] = [];
  let nextOutcome: DeletedDownloadOutcome["outcome"] = "done";
  let deleteError: Error | null = null;
  let beforeDelete: (() => void) | null = null;
  const app = await bootLibraryApp({
    modules: options.modules ?? ["tv", "anime", "movies"],
  });
  cleanups.push(app.close);
  if (options.recycleDays !== undefined) {
    app.settings.set("library.recycleDays", options.recycleDays);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-part-removal-"));
  const root = path.join(dir, "tv");
  mkdirSync(root, { recursive: true });
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const folder = app.library.addRootFolder("tv", root);
  const showId = app.addSeries("Show");
  app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [folder.id, showId]);
  const season1 = app.addSeason(showId, 1);
  const season2 = app.addSeason(showId, 2);
  const ep1 = app.addEpisode({ seriesId: showId, seasonId: season1, number: 1 });
  const ep2 = app.addEpisode({ seriesId: showId, seasonId: season1, number: 2 });
  const ep3 = app.addEpisode({ seriesId: showId, seasonId: season2, number: 1 });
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

  // Override deleteDownloads so client behavior is deterministic without network calls.
  Object.assign(app.downloadsService, {
    deleteDownloads: async (
      ids: readonly number[],
      deleteFiles: boolean,
    ): Promise<readonly DeletedDownloadOutcome[]> => {
      await Promise.resolve();
      if (deleteError !== null) {
        throw deleteError;
      }
      beforeDelete?.();
      removedDownloads.push({ ids: [...ids], deleteFiles });
      return ids.map((id) => {
        const row = app.downloads.findDownload(id);
        const disabled = app.downloads.findDownloadClient(row?.downloadClientId ?? 0)?.enabled === false;
        const outcome = disabled ? "disabled" : nextOutcome;
        if (outcome === "done" && row !== null) {
          app.downloads.updateDownload(id, { status: "deleted" });
        }
        return { downloadId: id, releaseTitle: row?.releaseTitle ?? "", outcome };
      });
    },
  });

  const files = createMediaFilesRepository(app.db);
  const writeFile = (relative: string, bytes = "video"): string => {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, bytes);
    return full;
  };
  const addFile = (
    relative: string,
    episodeIds: readonly number[],
    opts: { readonly downloadId?: number | null; readonly versionId?: number | null; readonly quality?: string } = {},
  ): number => {
    const full = writeFile(relative);
    const created = files.createMediaFile({
      itemId: showId,
      path: full,
      relativePath: relative,
      size: 1000,
      quality: opts.quality ?? "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: opts.versionId ?? null,
    });
    for (const episodeId of episodeIds) {
      files.linkEpisode({ mediaFileId: created.id, episodeId });
    }
    return created.id;
  };
  const addDownload = (
    releaseTitle: string,
    status: string,
    opts: { readonly episodeId?: number | null; readonly enabled?: boolean } = {},
  ): number => {
    app.downloads.updateDownloadClient(client.id, { enabled: opts.enabled ?? true });
    return app.downloads.createDownload({
      itemId: showId,
      episodeId: opts.episodeId ?? null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle,
      clientId: `hash-${releaseTitle}`,
      category: "tv",
      size: 0,
      status,
    }).id;
  };
  return {
    app,
    dir,
    root,
    showId,
    season1,
    season2,
    ep1,
    ep2,
    ep3,
    clientId: client.id,
    removedDownloads,
    events,
    writeFile,
    addFile,
    addDownload,
    setClientOutcome: (outcome) => {
      nextOutcome = outcome;
    },
    setDeleteError: (error) => {
      deleteError = error;
    },
    setBeforeDelete: (hook) => {
      beforeDelete = hook;
    },
  };
}

function episodeMonitored(app: LibraryApp, id: number): boolean {
  return (
    app.library
      .findEpisodesBySeries(
        app.db.query<{ s: number }, [number]>("SELECT series_id AS s FROM episodes WHERE id = ?").get(id)?.s ?? 0,
      )
      .find((e) => e.id === id)?.monitored ?? false
  );
}

describe("part removal planner & executor (#168 Step 2)", () => {
  test("Rule 4 & 10 & 9 & 22 & 23: season pack deletes files + torrent, turns off season & episodes, notifies servers, restores with message", async () => {
    const f = await setup();
    const packId = f.addDownload("Show.S01.1080p.BluRay", "imported");
    f.addFile("Show/S01E01.mkv", [f.ep1], { downloadId: packId });
    f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: packId });

    const page = await f.app.get(`/tv/${String(f.showId)}/files/delete?season=${String(f.season1)}`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Delete 2 files");
    expect(page.html).toContain("Remove:");
    expect(page.html).toContain("Show.S01.1080p.BluRay");
    expect(page.html).toContain("switches off 1 season and 2 episodes");

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "season", seasonId: f.season1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    const deleted = await executePartRemoval(
      {
        ...f.app,
        publish: (name, payload) => {
          f.events.push({ name, payload });
        },
      },
      { module: "tv", itemId: f.showId, scope: { kind: "season", seasonId: f.season1 } },
      plan.signature,
    );
    expect(deleted.kind).toBe("deleted");
    if (deleted.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(f.removedDownloads).toEqual([{ ids: [packId], deleteFiles: true }]);
    expect(f.app.library.findSeasonsBySeries(f.showId).find((s) => s.id === f.season1)?.monitored).toBe(false);
    expect(episodeMonitored(f.app, f.ep1)).toBe(false);
    expect(episodeMonitored(f.app, f.ep2)).toBe(false);
    expect(existsSync(path.join(f.root, "Show/S01E01.mkv"))).toBe(false);
    expect(f.events.some(({ name }) => name === "media.deleted")).toBe(true);

    const { recycledId } = deleted;
    expect(recycledId).not.toBeNull();
    const restoreRes = await f.app.post(`/recycled/${String(recycledId ?? 0)}/restore`, []);
    expect(restoreRes.status).toBe(303);
    expect(readFlash(restoreRes.headers.get("set-cookie"))?.message).toBe(
      'Put back 2 files of "Show". The torrent does not come back.',
    );
    expect(existsSync(path.join(f.root, "Show/S01E01.mkv"))).toBe(true);
    expect(f.app.library.findSeasonsBySeries(f.showId).find((s) => s.id === f.season1)?.monitored).toBe(true);
    expect(episodeMonitored(f.app, f.ep1)).toBe(true);
    expect(episodeMonitored(f.app, f.ep2)).toBe(true);
  });

  test("Rule 4 (partial) & 11: deleting one episode keeps season on and keeps shared torrent naming held episodes", async () => {
    const f = await setup();
    const packId = f.addDownload("Show.Complete.1080p", "imported");
    f.addFile("Show/S01E01.mkv", [f.ep1], { downloadId: packId });
    f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: packId });
    f.addFile("Show/S02E01.mkv", [f.ep3], { downloadId: packId });

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    expect(plan.seasonsToUnmonitor).toEqual([]);
    expect(plan.episodesToUnmonitor).toEqual([f.ep1]);
    expect(plan.downloadsToRemove).toEqual([]);
    expect(plan.downloadsToKeep[0]?.heldItems).toEqual(["S01E02", "S02E01"]);

    const page = await f.app.get(`/tv/${String(f.showId)}/files/delete?episode=${String(f.ep1)}`);
    expect(page.html).toContain("Disk space is not free until this torrent goes.");
    expect(page.html).toContain("S01E02, S02E01");

    const outcome = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      plan.signature,
    );
    expect(outcome.kind).toBe("deleted");
    expect(f.removedDownloads).toEqual([{ ids: [], deleteFiles: true }]);
    expect(f.app.library.findSeasonsBySeries(f.showId).find((s) => s.id === f.season1)?.monitored).toBe(true);
    expect(episodeMonitored(f.app, f.ep1)).toBe(false);
    expect(episodeMonitored(f.app, f.ep2)).toBe(true);
  });

  test("Rule 6 & 7: multi-episode file is one line and versions are grouped by name", async () => {
    const f = await setup();
    const version = createVersionsRepository(f.app.db).add({ itemId: f.showId, name: "4K", qualityProfileId: null });
    f.addFile("Show/S01E01E02.mkv", [f.ep1, f.ep2], { quality: "1080p WEB-DL" });
    f.addFile("Show/4K/S01E01.mkv", [f.ep1], { versionId: version.id, quality: "2160p BluRay" });

    const page = await f.app.get(`/tv/${String(f.showId)}/files/delete?season=${String(f.season1)}`);
    expect(page.html).toContain("S01E01–E02");
    expect(page.html).toContain("4K");
    expect(page.html).toContain("Main");

    // Unticking the 4K file keeps ep1 monitored via preview.
    const ownId =
      f.app.db.query<{ id: number }, []>("SELECT id FROM media_files WHERE version_id IS NULL").get()?.id ?? 0;
    const preview = await f.app.post(`/tv/${String(f.showId)}/files/delete`, [
      ["season", String(f.season1)],
      ["intent", "preview"],
      ["file", String(ownId)],
    ]);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain("Delete 1 file");
    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "season", seasonId: f.season1 },
      selectedFileIds: [ownId],
    });
    expect(plan?.episodesToUnmonitor).toEqual([f.ep2]);
  });

  test("Rule 8: failed recycle move rolls back earlier files and changes no torrent or DB row", async () => {
    const f = await setup();
    const dlId = f.addDownload("Show.S01.1080p", "imported");
    const f1 = f.addFile("Show/S01E01.mkv", [f.ep1], { downloadId: dlId });
    const f2 = f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: dlId });
    // Replace the second file with a directory so recycle throws RecycleError.
    const badPath = path.join(f.root, "Show/S01E02.mkv");
    rmSync(badPath);
    mkdirSync(badPath);

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "season", seasonId: f.season1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    await expect(
      executePartRemoval(
        f.app,
        { module: "tv", itemId: f.showId, scope: { kind: "season", seasonId: f.season1 } },
        plan.signature,
      ),
    ).rejects.toThrow(/folder/iu);

    expect(existsSync(path.join(f.root, "Show/S01E01.mkv"))).toBe(true);
    expect(f.removedDownloads).toEqual([]);
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(f.showId)
        .map((row) => row.id),
    ).toEqual([f1, f2]);
    expect(episodeMonitored(f.app, f.ep1)).toBe(true);
  });

  test("Rule 12: cancels running download covering only ticked episodes, keeps broader one and skips deleted on import", async () => {
    const f = await setup();
    const narrowId = f.addDownload("Show.S01E01.1080p", "downloading", { episodeId: f.ep1 });
    const broadId = f.addDownload("Show.S01.1080p", "downloading");
    f.addFile("Show/S01E01.mkv", [f.ep1]);

    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    expect(plan.downloadsToRemove.map((row) => [row.id, row.action])).toEqual([[narrowId, "cancel"]]);
    expect(plan.downloadsToKeep.map((row) => [row.id, row.action])).toEqual([[broadId, "keep"]]);

    const outcome = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      plan.signature,
    );
    expect(outcome.kind).toBe("deleted");
    expect(skippedDeletedEpisodes(f.app.db, f.showId, broadId).has(f.ep1)).toBe(true);

    // Importing the broader pack skips unmonitored deleted ep1 and imports ep2.
    const packDir = path.join(f.dir, "pack");
    mkdirSync(packDir, { recursive: true });
    writeFileSync(path.join(packDir, "Show.S01E01.1080p.mkv"), "ep1-bytes");
    writeFileSync(path.join(packDir, "Show.S01E02.1080p.mkv"), "ep2-bytes");
    const pipeline = createImportPipeline({
      db: f.app.db,
      downloads: f.app.downloads,
      library: f.app.library,
      settings: f.app.settings,
    });
    const imported = await pipeline.importDownload(broadId, { sourcePath: packDir, mode: "copy" });
    expect(imported.files.flatMap((file) => file.episodeIds)).toEqual([f.ep2]);
  });

  test("Rule 13 & 14: disabled or unreachable client still deletes files and names leftover torrent; unadded torrents untouched", async () => {
    const f = await setup();
    const dlId = f.addDownload("Show.S01E01.1080p", "imported", { episodeId: f.ep1, enabled: false });
    f.addFile("Show/S01E01.mkv", [f.ep1], { downloadId: dlId });
    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }

    const res = await f.app.post(`/tv/${String(f.showId)}/files/delete`, [
      ["episode", String(f.ep1)],
      ["signature", plan.signature],
      ["intent", "confirm"],
      ["file", String(plan.files[0]?.id ?? 0)],
    ]);
    expect(res.status).toBe(303);
    expect(existsSync(path.join(f.root, "Show/S01E01.mkv"))).toBe(false);
    expect(readFlash(res.headers.get("set-cookie"))?.message).toContain("Left in client: Show.S01E01.1080p");

    // Enabled client that is unreachable still deletes the file and names the leftover torrent.
    const downId = f.addDownload("Show.S01E02.1080p", "imported", { episodeId: f.ep2, enabled: true });
    f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: downId });
    f.setClientOutcome("unreachable");
    const plan2 = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep2 },
    });
    if (plan2 === null) {
      throw new Error("expected plan");
    }
    const downOutcome = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep2 } },
      plan2.signature,
    );
    expect(downOutcome.kind).toBe("deleted");
    expect(downOutcome.kind === "deleted" ? downOutcome.leftoverTorrents : []).toEqual(["Show.S01E02.1080p"]);
    expect(existsSync(path.join(f.root, "Show/S01E02.mkv"))).toBe(false);

    // Rule 14: a file with no managed source torrent leaves downloads untouched.
    f.removedDownloads.length = 0;
    f.addFile("Show/S02E01.mkv", [f.ep3]);
    const ownPage = await f.app.get(`/tv/${String(f.showId)}/files/delete?episode=${String(f.ep3)}`);
    expect(ownPage.html).toContain("No torrent managed by Cevarr is tied to the ticked files.");
    const plan3 = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep3 },
    });
    if (plan3 === null) {
      throw new Error("expected plan");
    }
    const ownOutcome = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep3 } },
      plan3.signature,
    );
    expect(ownOutcome.kind).toBe("deleted");
    expect(f.removedDownloads).toEqual([{ ids: [], deleteFiles: true }]);
  });

  test("recycle failure escapes HTML in notice and deleteDownloads throw puts recycled files back", async () => {
    const f = await setup();
    const xssFile = "Show/<script>x</script>.mkv";
    const xssId = f.addFile(xssFile, [f.ep1]);
    const full = path.join(f.root, xssFile);
    rmSync(full);
    mkdirSync(full);
    const badPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (badPlan === null) {
      throw new Error("expected plan");
    }
    const errRes = await f.app.post(`/tv/${String(f.showId)}/files/delete`, [
      ["episode", String(f.ep1)],
      ["signature", badPlan.signature],
      ["intent", "confirm"],
      ["file", String(xssId)],
    ]);
    expect(errRes.status).toBe(500);
    const errHtml = await errRes.text();
    expect(errHtml).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(errHtml).not.toContain("<script>x</script>");

    // If deleteDownloads throws after recycling files, putBack restores them and clears recycled rows.
    const dlId = f.addDownload("Show.S01E02.1080p", "imported");
    const okId = f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: dlId });
    const okPlan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep2 },
    });
    if (okPlan === null) {
      throw new Error("expected plan");
    }
    f.setDeleteError(new Error("boom"));
    await expect(
      executePartRemoval(
        f.app,
        { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep2 } },
        okPlan.signature,
      ),
    ).rejects.toThrow("boom");
    expect(existsSync(path.join(f.root, "Show/S01E02.mkv"))).toBe(true);
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(f.showId)
        .some((row) => row.id === okId),
    ).toBe(true);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM recycled").get()?.c).toBe(0);
  });

  test("edge cases: gone file, stale signature / double-click, import during removal, and missing movie 404", async () => {
    const f = await setup();
    const fileId = f.addFile("Show/S01E01.mkv", [f.ep1]);
    rmSync(path.join(f.root, "Show/S01E01.mkv"));
    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    expect(plan.files[0]?.exists).toBe(false);
    const stale = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      "wrong",
    );
    expect(stale.kind).toBe("changed");

    const ok = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      plan.signature,
    );
    expect(ok.kind).toBe("deleted");
    expect(ok.kind === "deleted" ? ok.recycledId : -1).toBeNull();
    const second = await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      plan.signature,
    );
    expect(second.kind).toBe("changed");
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(f.showId)
        .some((row) => row.id === fileId),
    ).toBe(false);

    // Import finishing during torrent deletion keeps the newly imported row intact.
    const dlId = f.addDownload("Show.S01E02.1080p", "imported");
    f.addFile("Show/S01E02.mkv", [f.ep2], { downloadId: dlId });
    const plan2 = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep2 },
    });
    if (plan2 === null) {
      throw new Error("expected plan");
    }
    let concurrentId = 0;
    f.setBeforeDelete(() => {
      concurrentId = f.addFile("Show/S02E01.mkv", [f.ep3]);
    });
    await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep2 } },
      plan2.signature,
    );
    expect(
      createMediaFilesRepository(f.app.db)
        .findMediaFilesByItem(f.showId)
        .map((row) => row.id),
    ).toEqual([concurrentId]);

    const movieRoute = await f.app.get("/movies/999999/files/delete");
    expect(movieRoute.status).toBe(404);
  });

  test("recycle off deletes torrent first then unlinks files, and page says deleted for good", async () => {
    const f = await setup({ recycleDays: "0" });
    const dlId = f.addDownload("Show.S01E01.1080p", "imported");
    f.addFile("Show/S01E01.mkv", [f.ep1], { downloadId: dlId });
    const page = await f.app.get(`/tv/${String(f.showId)}/files/delete?episode=${String(f.ep1)}`);
    expect(page.html).toContain("deleted for good");
    const plan = planPartRemoval(f.app, {
      module: "tv",
      itemId: f.showId,
      scope: { kind: "episode", episodeId: f.ep1 },
    });
    if (plan === null) {
      throw new Error("expected plan");
    }
    const order: string[] = [];
    f.setBeforeDelete(() => {
      order.push(existsSync(path.join(f.root, "Show/S01E01.mkv")) ? "torrent-while-file-exists" : "file-gone-early");
    });
    await executePartRemoval(
      f.app,
      { module: "tv", itemId: f.showId, scope: { kind: "episode", episodeId: f.ep1 } },
      plan.signature,
    );
    expect(order).toEqual(["torrent-while-file-exists"]);
    expect(existsSync(path.join(f.root, "Show/S01E01.mkv"))).toBe(false);
  });
});
