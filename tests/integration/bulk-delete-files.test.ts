import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger, createMediaFilesRepository, createReleasesRepository, createSeenReleases } from "../../src/core";
import type { DeletedDownloadOutcome } from "../../src/core/downloads/service";
import type { IndexerAdapter, Release } from "../../src/core/indexers/types";
import { BACKLOG_GRAB_LIMIT, BACKLOG_ITEM_LIMIT, createJobHandlers } from "../../src/core/job-handlers";
import { parseBulkFileSnapshot, remainingDailySearchBudget } from "../../src/core/library/bulk-delete-files";
import { listRecycled } from "../../src/core/library/recycle";
import { createVersionsRepository } from "../../src/core/library/versions";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createReplacementRequestsRepository } from "../../src/core/releases/replacement-requests";
import { recordDailySearchUsage } from "../../src/core/search-outcomes";
import { readFlash } from "../../src/ui/flash";
import { testGrabDecision } from "../fixtures/grab-decision";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    fn();
  }
});

function said(response: Response): string {
  return flashOf(response).replaceAll(String.raw`\"`, '"');
}

function flashCookie(response: Response): string | null {
  return response.headers.get("set-cookie");
}

function extractInputValue(html: string, name: string): string {
  const match = new RegExp(`name="${name}"[^>]*value="([^"]*)"`, "u").exec(html);
  return match?.[1] ?? "";
}

function ticked(ids: readonly number[]): (readonly [string, string])[] {
  return ids.map((id) => ["ids", String(id)] as const);
}

function named(ids: readonly number[]): readonly [string, string] {
  return ["items", ids.join(",")];
}

const NO_RELEASES = (): Release[] => [];

interface Fixture {
  readonly app: LibraryApp;
  readonly dir: string;
  readonly movieRoot: string;
  readonly tvRoot: string;
  readonly clientId: number;
  readonly removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[];
  readonly searchQueries: string[];
  readonly grabbedTitles: string[];
  readonly setReleases: (fn: (query: string) => Release[]) => void;
  readonly addMovieFile: (
    itemId: number,
    relative: string,
    opts?: { readonly size?: number; readonly downloadId?: number | null; readonly root?: string },
  ) => { readonly fileId: number; readonly filePath: string };
  readonly addTvFile: (
    target: { readonly itemId: number; readonly episodeIds: readonly number[] },
    relative: string,
    opts?: { readonly size?: number; readonly downloadId?: number | null },
  ) => { readonly fileId: number; readonly filePath: string };
  readonly addDownload: (
    itemId: number,
    releaseTitle: string,
    opts: { readonly clientId: string; readonly status?: string },
  ) => number;
}

async function setup(): Promise<Fixture> {
  const app = await bootLibraryApp({ modules: ["movies", "tv"] });
  cleanups.push(app.close);

  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-bulk-files-"));
  cleanups.push(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  const movieRoot = path.join(dir, "movies");
  const tvRoot = path.join(dir, "tv");
  mkdirSync(movieRoot, { recursive: true });
  mkdirSync(tvRoot, { recursive: true });
  const movieFolder = app.library.addRootFolder("movies", movieRoot);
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

  const removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[] = [];
  const grabbedTitles: string[] = [];
  Object.assign(app.downloadsService, {
    deleteDownloads: async (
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
    },
    grab: async (request: {
      readonly itemId: number;
      readonly releaseTitle: string;
      readonly indexerId?: number | null;
    }) => {
      await Promise.resolve();
      grabbedTitles.push(request.releaseTitle);
      return app.downloads.createDownload({
        itemId: request.itemId,
        episodeId: null,
        indexerId: request.indexerId ?? null,
        downloadClientId: client.id,
        releaseTitle: request.releaseTitle,
        clientId: `grab-${String(grabbedTitles.length)}`,
        category: "movies",
        status: "grabbed",
        size: 2000,
      });
    },
  });

  const indexer = app.indexers.add({
    name: "Idx",
    url: "http://idx.test",
    apiKey: "k",
    enabled: true,
    priority: 1,
    mediaScope: "both",
    rateLimitMs: 0,
    protocol: "torrent",
  });
  const searchQueries: string[] = [];
  let releaseFactory: (query: string) => Release[] = NO_RELEASES;
  const fakeAdapter: IndexerAdapter = {
    id: String(indexer.id),
    name: indexer.name,
    url: indexer.url,
    mediaScope: indexer.mediaScope,
    supports: () => true,
    search: async ({ query }) => {
      await Promise.resolve();
      searchQueries.push(query);
      return releaseFactory(query);
    },
    rssFeed: async () => {
      await Promise.resolve();
      return [];
    },
    fetchCaps: async () => {
      await Promise.resolve();
      return { searchModes: ["search", "movie-search", "tv-search"], categories: [] };
    },
  };
  const originalAdapterFor = app.indexers.adapterFor.bind(app.indexers);
  Object.assign(app.indexers, {
    adapterFor: (id: number) => (id === indexer.id ? fakeAdapter : originalAdapterFor(id)),
    search: async ({ query }: { readonly query: string }) => {
      await Promise.resolve();
      searchQueries.push(query);
      return releaseFactory(query);
    },
  });

  const mediaFiles = createMediaFilesRepository(app.db);
  const addMovieFile: Fixture["addMovieFile"] = (itemId, relative, opts = {}) => {
    const root = opts.root ?? movieRoot;
    if (root === movieRoot) {
      app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [movieFolder.id, itemId]);
    }
    const filePath = path.join(root, relative);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "video-data");
    const created = mediaFiles.createMediaFile({
      itemId,
      path: filePath,
      relativePath: relative,
      size: opts.size ?? 1024,
      quality: "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "OLD",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: null,
    });
    return { fileId: created.id, filePath };
  };

  const addTvFile: Fixture["addTvFile"] = ({ itemId, episodeIds }, relative, opts = {}) => {
    app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [tvFolder.id, itemId]);
    const filePath = path.join(tvRoot, relative);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "episode-data");
    const created = mediaFiles.createMediaFile({
      itemId,
      path: filePath,
      relativePath: relative,
      size: opts.size ?? 2048,
      quality: "1080p WEB-DL",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "OLD",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: null,
    });
    for (const epId of episodeIds) {
      mediaFiles.linkEpisode({ mediaFileId: created.id, episodeId: epId });
    }
    return { fileId: created.id, filePath };
  };

  const addDownload: Fixture["addDownload"] = (itemId, releaseTitle, opts) =>
    app.downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: indexer.id,
      downloadClientId: client.id,
      releaseTitle,
      clientId: opts.clientId,
      category: "movies",
      status: opts.status ?? "imported",
      size: 4096,
    }).id;

  return {
    app,
    dir,
    movieRoot,
    tvRoot,
    clientId: client.id,
    removedDownloads,
    searchQueries,
    grabbedTitles,
    setReleases: (fn) => {
      releaseFactory = fn;
    },
    addMovieFile,
    addTvFile,
    addDownload,
  };
}

function makeRelease(title: string, guid: string): Release {
  return {
    title,
    guid,
    link: `http://idx.test/dl/${guid}.torrent`,
    infohash: null,
    size: 2_000_000_000,
    publishDate: "2026-01-01T00:00:00Z",
    indexer: "Idx",
    protocol: "torrent",
    seeders: 25,
    leechers: 2,
    peers: 27,
    category: { id: "2000", name: "Movies" },
    categories: [2000],
  };
}

describe("bulk delete files preview and validation", () => {
  test("lists Delete files on the library page and previews file counts, sizes and batch-shared torrents", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival");
    const m2 = fx.app.addMovie("Solaris");
    const m3 = fx.app.addMovie("Stalker");
    const m4 = fx.app.addMovie("Empty Film");

    // Torrent shared only between m1 and m2 (both selected) -> Remove.
    const batchShared = fx.addDownload(m1, "SciFi.Pack.1080p.BluRay-GRP", {
      clientId: "aaaa000000000000000000000000000000000001",
    });
    // Torrent shared between m2 (selected) and m3 (unselected) -> Keep, naming Stalker.
    const externalShared = fx.addDownload(m2, "Tarkovsky.Pack.1080p.BluRay-GRP", {
      clientId: "bbbb000000000000000000000000000000000002",
    });
    // In-flight download on m1 -> Cancel when after=stop.
    fx.addDownload(m1, "Arrival.2020.2160p.REMUX-GRP", {
      clientId: "cccc000000000000000000000000000000000003",
      status: "downloading",
    });

    fx.addMovieFile(m1, "Arrival/Arrival.mkv", { size: 2048, downloadId: batchShared });
    fx.addMovieFile(m2, "Solaris/Solaris.1.mkv", { size: 1024, downloadId: batchShared });
    fx.addMovieFile(m2, "Solaris/Solaris.2.mkv", { size: 3072, downloadId: externalShared });
    fx.addMovieFile(m3, "Stalker/Stalker.mkv", { size: 4096, downloadId: externalShared });

    const list = await fx.app.get("/movies");
    expect(list.html).toContain('formaction="/movies/delete-files-selected"');
    expect(list.html).toContain("Delete files");

    const preview = await fx.app.post("/movies/delete-files-selected", [...ticked([m1, m2, m4]), ["filter", "all"]]);
    const html = await preview.text();

    expect(preview.status).toBe(200);
    expect(html).toContain("Arrival (2020)");
    expect(html).toContain("1 file");
    expect(html).toContain("2.0 KB");
    expect(html).toContain("Solaris (2020)");
    expect(html).toContain("2 files");
    expect(html).toContain("4.0 KB");
    expect(html).toContain("Empty Film (2020)");
    expect(html).toContain("No files");
    expect(html).toContain("<strong>Remove:</strong> SciFi.Pack.1080p.BluRay-GRP");
    expect(html).toContain("<strong>Cancel:</strong> Arrival.2020.2160p.REMUX-GRP");
    expect(html).toContain("<strong>Keep:</strong> Tarkovsky.Pack.1080p.BluRay-GRP");
    expect(html).toContain("Still holds: Stalker.");
    expect(html).toContain(
      `/movies?filter=all&amp;selected=${String(m1)}&amp;selected=${String(m2)}&amp;selected=${String(m4)}`,
    );
  });

  test("Update plan switches modes and rejects confirming a destructive mode from a keep-files snapshot", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival");
    const dl = fx.addDownload(m1, "Arrival.2020.1080p.BluRay-OLD", {
      clientId: "aaaa000000000000000000000000000000000010",
    });
    const { filePath } = fx.addMovieFile(m1, "Arrival/Arrival.mkv", { downloadId: dl });

    const preview = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1]),
      ["after", "replace"],
      ["intent", "preview"],
    ]);
    const html = await preview.text();
    expect(preview.status).toBe(200);
    expect(html).toContain("Kept for now");
    expect(html).toContain("Get another release");

    const keepSnapshot = extractInputValue(html, "snapshot");
    expect(parseBulkFileSnapshot(keepSnapshot)?.mode).toBe("k");

    // Trying to confirm after=stop with a mode="k" snapshot must return 409 and delete nothing.
    const conflict = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1]),
      ["after", "stop"],
      ["snapshot", keepSnapshot],
      ["intent", "confirm"],
    ]);
    expect(conflict.status).toBe(409);
    expect(existsSync(filePath)).toBe(true);
    expect(fx.removedDownloads).toEqual([]);

    // Corrupt snapshot also returns 409 without throwing.
    const bad = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1]),
      ["after", "stop"],
      ["snapshot", "not-valid-base64!!!"],
      ["intent", "confirm"],
    ]);
    expect(bad.status).toBe(409);
    expect(existsSync(filePath)).toBe(true);
  });

  test("escapes &, quotes and < once without double-escaping on confirmation and recycle pages", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie('Tom & Jerry "2021" <HD>');
    const m2 = fx.app.addMovie('Pride & Prejudice "Special"');
    fx.addMovieFile(m1, "Tom/Tom.mkv");
    fx.addMovieFile(m2, "Pride/Pride.mkv");

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const previewHtml = await preview.text();
    expect(previewHtml).toContain("Tom &amp; Jerry &quot;2021&quot; &lt;HD&gt;");
    expect(previewHtml).not.toContain("&amp;amp;");
    expect(previewHtml).not.toContain("&amp;quot;");

    const snapshot = extractInputValue(previewHtml, "snapshot");
    await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    const { html: recycledHtml } = await fx.app.get("/recently-deleted");
    expect(recycledHtml).toContain("Tom &amp; Jerry &quot;2021&quot; &lt;HD&gt;");
    expect(recycledHtml).toContain("Pride &amp; Prejudice &quot;Special&quot;");
    expect(recycledHtml).not.toContain("&amp;amp;");
    expect(recycledHtml).not.toContain("&amp;quot;");
  });

  test("isolates an unreadable title during preview, keeps shared torrents safe, and formats plural missing files cleanly", async () => {
    const fx = await setup();
    const unreadable = fx.app.addMovie("Broken Folder");
    const healthy = fx.app.addMovie("Healthy Movie");
    const missing = fx.app.addMovie("Gone Files");

    const shared = fx.addDownload(unreadable, "Shared.Unreadable.1080p-GRP", {
      clientId: "aaaa111100000000000000000000000000000001",
    });
    const brokenDir = path.join(fx.movieRoot, "BrokenPreviewDir");
    fx.addMovieFile(unreadable, "BrokenPreviewDir/film.mkv", { downloadId: shared });
    const healthyFile = fx.addMovieFile(healthy, "HealthyPreview/film.mkv", { downloadId: shared });
    const gone1 = fx.addMovieFile(missing, "Gone/part1.mkv");
    const gone2 = fx.addMovieFile(missing, "Gone/part2.mkv");

    // Break BrokenPreviewDir before preview (ENOTDIR) and remove both files of Gone Files from disk.
    rmSync(brokenDir, { recursive: true, force: true });
    writeFileSync(brokenDir, "file-replacing-dir");
    rmSync(gone1.filePath, { force: true });
    rmSync(gone2.filePath, { force: true });

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([unreadable, healthy, missing]));
    const html = await preview.text();

    expect(preview.status).toBe(200);
    expect(html).toContain("Broken Folder (2020)");
    expect(html).toContain("Could not read files");
    expect(html).toContain("2 files (2 not on disk)");
    expect(html).not.toContain("not on disks");
    // Shared torrent MUST stay in Keep because Broken Folder is excluded from the deletion snapshot.
    expect(html).toContain("<strong>Keep:</strong> Shared.Unreadable.1080p-GRP");
    expect(html).toContain("Still holds: Broken Folder.");

    const snapshot = extractInputValue(html, "snapshot");
    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([unreadable, healthy, missing]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);
    expect(confirmed.status).toBe(303);
    expect(existsSync(healthyFile.filePath)).toBe(false);
    expect(fx.removedDownloads.flatMap(({ ids }) => ids)).toEqual([]);
  });
});

describe("bulk delete files execution and grouped put back", () => {
  test("deletes files, keeps titles, removes batch-shared torrents, and puts all titles back together", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival");
    const m2 = fx.app.addMovie("Solaris");
    const m3 = fx.app.addMovie("Stalker");
    const batchShared = fx.addDownload(m1, "Pack.Both.1080p-GRP", {
      clientId: "aaaa000000000000000000000000000000000020",
    });
    const keptShared = fx.addDownload(m2, "Pack.Kept.1080p-GRP", {
      clientId: "bbbb000000000000000000000000000000000021",
    });

    const f1 = fx.addMovieFile(m1, "Arrival/Arrival.mkv", { downloadId: batchShared });
    const f2 = fx.addMovieFile(m2, "Solaris/Solaris.1.mkv", { downloadId: batchShared });
    const f2b = fx.addMovieFile(m2, "Solaris/Solaris.2.mkv", { downloadId: keptShared });
    const f3 = fx.addMovieFile(m3, "Stalker/Stalker.mkv", { downloadId: keptShared });

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");

    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("location")).toBe("/movies");
    expect(said(confirmed)).toContain("Deleted 3 files of 2 movies.");
    expect(said(confirmed)).toContain("Deleted files wait in the recycle folder for 7 days.");

    // Flash cookie carries a valid POST action to restore the whole group.
    const parsedFlash = readFlash(flashCookie(confirmed));
    expect(parsedFlash?.action?.method).toBe("post");
    expect(parsedFlash?.action?.label).toBe("Put back all");
    expect(parsedFlash?.action?.href).toMatch(/^\/recycled\/group\/[\w-]+\/restore$/u);

    // Titles stay in the library, unmonitored; files gone from disk; batch-shared torrent removed, external kept.
    expect(fx.app.library.findItemById(m1)?.monitor).toBe(false);
    expect(fx.app.library.findItemById(m2)?.monitor).toBe(false);
    expect(existsSync(f1.filePath)).toBe(false);
    expect(existsSync(f2.filePath)).toBe(false);
    expect(existsSync(f2b.filePath)).toBe(false);
    expect(existsSync(f3.filePath)).toBe(true);
    expect(fx.removedDownloads.flatMap(({ ids }) => ids)).toEqual([batchShared]);

    // /recently-deleted shows ONE grouped row for both titles.
    const { html: listHtml } = await fx.app.get("/recently-deleted");
    const restoreHref = parsedFlash?.action?.href ?? "";
    expect(listHtml).toContain(`action="${restoreHref}"`);
    expect(listHtml).toContain("Put back all");
    expect(listHtml).toContain("2 movies:");
    expect(listHtml).toContain("Arrival");
    expect(listHtml).toContain("Solaris");

    // Put back all restores both titles' files, media_files rows, and prior monitoring together.
    const restored = await fx.app.post(restoreHref);
    expect(restored.status).toBe(303);
    expect(restored.headers.get("location")).toBe("/movies");
    expect(said(restored)).toContain("Put back 3 files of 2 movies.");
    expect(existsSync(f1.filePath)).toBe(true);
    expect(existsSync(f2.filePath)).toBe(true);
    expect(existsSync(f2b.filePath)).toBe(true);
    expect(fx.app.library.findItemById(m1)?.monitor).toBe(true);
    expect(fx.app.library.findItemById(m2)?.monitor).toBe(true);
    expect(listRecycled(fx.app.db)).toEqual([]);
  });

  test("grouped put back isolates a blocked title and restores the others, and group delete removes all", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival");
    const m2 = fx.app.addMovie("Solaris");
    const f1 = fx.addMovieFile(m1, "Arrival/Arrival.mkv");
    const f2 = fx.addMovieFile(m2, "Solaris/Solaris.mkv");

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);
    const restoreHref = readFlash(flashCookie(confirmed))?.action?.href ?? "";

    // Put a blocking file where Arrival used to live.
    writeFileSync(f1.filePath, "replacement");
    const partial = await fx.app.post(restoreHref);
    expect(partial.status).toBe(303);
    expect(partial.headers.get("location")).toBe("/recently-deleted#recycle-folder");
    expect(said(partial)).toContain('"type":"error"');
    expect(said(partial)).toContain("Put back 1 file of 1 movie.");
    expect(said(partial)).toContain('"Arrival" could not be put back:');
    expect(existsSync(f2.filePath)).toBe(true);
    expect(fx.app.library.findItemById(m2)?.monitor).toBe(true);

    // Arrival stays as a single ungrouped entry in the recycle folder.
    const remaining = listRecycled(fx.app.db);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.title).toBe("Arrival");
    expect(remaining[0]?.batchGroup).toBeNull();

    // Now test group Delete now with two fresh titles.
    const m3 = fx.app.addMovie("Dune");
    const m4 = fx.app.addMovie("Blade Runner");
    fx.addMovieFile(m3, "Dune/Dune.mkv");
    fx.addMovieFile(m4, "Blade/Blade.mkv");
    const preview2 = await fx.app.post("/movies/delete-files-selected", ticked([m3, m4]));
    const snap2 = extractInputValue(await preview2.text(), "snapshot");
    const confirmed2 = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m3, m4]),
      ["after", "stop"],
      ["snapshot", snap2],
      ["intent", "confirm"],
    ]);
    const groupHref = readFlash(flashCookie(confirmed2))?.action?.href ?? "";
    const deleteHref = groupHref.replace(/\/restore$/u, "/delete");
    const deleted = await fx.app.post(deleteHref);
    expect(said(deleted)).toContain("Deleted the files for good.");
    expect(listRecycled(fx.app.db)).toHaveLength(1);

    // Unknown or invalid group keys fail cleanly with info flash.
    const missing = await fx.app.post("/recycled/group/no-such-group/restore");
    expect(said(missing)).toContain("no longer in the recycle folder");
  });

  test("single recycled title clears batch_group and uses single Put back", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival");
    const m2 = fx.app.addMovie("Empty");
    fx.addMovieFile(m1, "Arrival/Arrival.mkv");

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);
    const flash = readFlash(flashCookie(confirmed));
    expect(flash?.action?.href).toMatch(/^\/recycled\/\d+\/restore$/u);
    expect(listRecycled(fx.app.db)[0]?.batchGroup).toBeNull();
  });

  test("handles TV series with seasons and episodes and unmonitors all of them", async () => {
    const fx = await setup();
    const s1 = fx.app.addSeries("Show One");
    const season1 = fx.app.addSeason(s1, 1);
    const ep1 = fx.app.addEpisode({ seriesId: s1, seasonId: season1, number: 1 });
    const s2 = fx.app.addSeries("Show Two");
    const season2 = fx.app.addSeason(s2, 1);
    const ep2 = fx.app.addEpisode({ seriesId: s2, seasonId: season2, number: 1 });

    const f1 = fx.addTvFile({ itemId: s1, episodeIds: [ep1] }, "Show One/S01E01.mkv");
    const f2 = fx.addTvFile({ itemId: s2, episodeIds: [ep2] }, "Show Two/S01E01.mkv");

    const preview = await fx.app.post("/tv/delete-files-selected", ticked([s1, s2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const confirmed = await fx.app.post("/tv/delete-files-selected/confirm", [
      named([s1, s2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(confirmed.headers.get("location")).toBe("/tv");
    expect(existsSync(f1.filePath)).toBe(false);
    expect(existsSync(f2.filePath)).toBe(false);
    expect(fx.app.library.findEpisodesBySeries(s1)[0]?.monitored).toBe(false);
    expect(fx.app.library.findEpisodesBySeries(s2)[0]?.monitored).toBe(false);

    // Put back all restores both series' files and episode monitoring.
    const restoreHref = readFlash(flashCookie(confirmed))?.action?.href ?? "";
    await fx.app.post(restoreHref);
    expect(existsSync(f1.filePath)).toBe(true);
    expect(existsSync(f2.filePath)).toBe(true);
    expect(fx.app.library.findEpisodesBySeries(s1)[0]?.monitored).toBe(true);
    expect(fx.app.library.findEpisodesBySeries(s2)[0]?.monitored).toBe(true);
  });
});

describe("fault isolation and unapproved-torrent safety", () => {
  test("keeps a failing title intact and names it while deleting the others, and keeps shared torrents safe", async () => {
    const fx = await setup();
    const brokenRoot = path.join(fx.dir, "broken-movies");
    mkdirSync(brokenRoot, { recursive: true });
    const brokenFolder = fx.app.library.addRootFolder("movies", brokenRoot);
    // Blocking file where the recycle folder must be created causes RecycleError on brokenRoot only.
    writeFileSync(path.join(brokenRoot, ".cevarr-recycled"), "not-a-dir");

    const m1 = fx.app.addMovie("Broken Movie");
    const m2 = fx.app.addMovie("Good Movie");
    fx.app.db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [brokenFolder.id, m1]);

    const shared = fx.addDownload(m1, "Shared.Pack.1080p-GRP", {
      clientId: "dddd000000000000000000000000000000000001",
    });
    const f1 = fx.addMovieFile(m1, "Broken/Broken.mkv", { downloadId: shared, root: brokenRoot });
    const f2 = fx.addMovieFile(m2, "Good/Good.mkv", { downloadId: shared });

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");

    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(confirmed.status).toBe(303);
    expect(said(confirmed)).toContain('"type":"error"');
    expect(said(confirmed)).toContain('Deleted 1 file of "Good Movie".');
    expect(said(confirmed)).toContain('"Broken Movie" was left as it was:');
    expect(existsSync(f1.filePath)).toBe(true);
    expect(existsSync(f2.filePath)).toBe(false);
    // Shared torrent MUST stay because Broken Movie still holds its file!
    expect(fx.removedDownloads.flatMap(({ ids }) => ids)).toEqual([]);
  });

  test("refuses to delete a torrent that was not approved in the preview", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Selected");
    const m2 = fx.app.addMovie("Unselected Holder");
    const m3 = fx.app.addMovie("Unrelated");
    const shared = fx.addDownload(m1, "Shared.Pack.1080p-GRP", {
      clientId: "eeee000000000000000000000000000000000001",
    });
    const f1 = fx.addMovieFile(m1, "Selected/Selected.mkv", { downloadId: shared });
    const f2 = fx.addMovieFile(m2, "Holder/Holder.mkv", { downloadId: shared });
    const f3 = fx.addMovieFile(m3, "Unrelated/Unrelated.mkv");

    // At preview time, `shared` is in Keep (held by Unselected Holder), NOT in approved downloadsToRemove.
    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m3]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    expect(parseBulkFileSnapshot(snapshot)?.downloadsToRemove).toEqual([]);

    // Meanwhile, Unselected Holder's file row is removed in another tab -> `shared` would now become removable.
    fx.app.db.run("DELETE FROM media_files WHERE id = ?", [f2.fileId]);

    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m3]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(confirmed.status).toBe(303);
    expect(said(confirmed)).toContain('Deleted 1 file of "Unrelated".');
    expect(said(confirmed)).toContain('"Selected" was left as it was:');
    expect(existsSync(f1.filePath)).toBe(true);
    expect(existsSync(f3.filePath)).toBe(false);
    expect(fx.removedDownloads.flatMap(({ ids }) => ids)).toEqual([]);
  });

  test("catches unreadable file errors during planPartRemoval without aborting remaining titles or searches", async () => {
    const fx = await setup();
    const bad = fx.app.addMovie("Bad Path");
    const good = fx.app.addMovie("Healthy Film");
    const badDir = path.join(fx.movieRoot, "BadDir");
    fx.addMovieFile(bad, "BadDir/bad.mkv");
    const goodFile = fx.addMovieFile(good, "GoodDir/good.mkv");
    fx.setReleases((query) =>
      query.includes("Healthy Film") ? [makeRelease("Healthy.Film.2020.1080p.BluRay-NEW", "good-healthy")] : [],
    );

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([bad, good]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");

    // Replace BadDir with a regular file so lstatSync(".../BadDir/bad.mkv") throws ENOTDIR in planPartRemoval.
    rmSync(badDir, { recursive: true, force: true });
    writeFileSync(badDir, "not-a-directory");

    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([bad, good]),
      ["after", "replace"],
      ["deleteNow", "true"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(confirmed.status).toBe(303);
    expect(said(confirmed)).toContain('Deleted 1 file of "Healthy Film".');
    expect(said(confirmed)).toContain('"Bad Path" was left as it was:');
    expect(said(confirmed)).toContain("Grabbed Healthy.Film.2020.1080p.BluRay-NEW.");
    expect(existsSync(goodFile.filePath)).toBe(false);
    expect(fx.grabbedTitles).toEqual(["Healthy.Film.2020.1080p.BluRay-NEW"]);
    expect(readFlash(flashCookie(confirmed))?.action?.href).toMatch(/^\/recycled\/\d+\/restore$/u);
  });

  test("rejects overlapping confirmations on the same database so shared torrents and groups stay intact", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Alpha");
    const m2 = fx.app.addMovie("Beta");
    const shared = fx.addDownload(m1, "Alpha.Beta.Pack.1080p-GRP", {
      clientId: "ffff000000000000000000000000000000000001",
    });
    const f1 = fx.addMovieFile(m1, "Alpha/alpha.mkv", { downloadId: shared });
    const f2 = fx.addMovieFile(m2, "Beta/beta.mkv", { downloadId: shared });

    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");

    // Pause during the first title's deleteDownloads call to simulate a double-click / second tab.
    const barrier = Promise.withResolvers<boolean>();
    const proceed = Promise.withResolvers<boolean>();
    let pausedOnce = false;
    const baseDelete = fx.app.downloadsService.deleteDownloads.bind(fx.app.downloadsService);
    Object.assign(fx.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[], deleteFiles: boolean) => {
        if (!pausedOnce) {
          pausedOnce = true;
          barrier.resolve(true);
          await proceed.promise;
        }
        return baseDelete(ids, deleteFiles);
      },
    });

    const firstConfirm = fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);
    await barrier.promise;

    const secondConfirm = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);
    expect(secondConfirm.status).toBe(409);
    expect(await secondConfirm.text()).toContain("Another bulk file deletion is already running.");

    proceed.resolve(true);
    const firstResult = await firstConfirm;
    expect(firstResult.status).toBe(303);
    expect(existsSync(f1.filePath)).toBe(false);
    expect(existsSync(f2.filePath)).toBe(false);
    expect(fx.removedDownloads.flatMap(({ ids }) => ids)).toEqual([shared]);
    const flash = readFlash(flashCookie(firstResult));
    expect(flash?.action?.label).toBe("Put back all");
  });

  test("caps leftover torrent names so many disabled-client deletions never overflow the flash cookie", async () => {
    const fx = await setup();
    const disabledClient = fx.app.downloads.createDownloadClient({
      name: "Disabled Client",
      type: "qbittorrent",
      baseUrl: "http://off.test",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: false,
    });
    Object.assign(fx.app.downloadsService, {
      deleteDownloads: async (ids: readonly number[]): Promise<readonly DeletedDownloadOutcome[]> => {
        await Promise.resolve();
        return ids.map((id) => ({
          downloadId: id,
          releaseTitle: fx.app.downloads.findDownload(id)?.releaseTitle ?? "",
          outcome: "disabled",
        }));
      },
    });

    const ids: number[] = [];
    for (let i = 1; i <= 60; i += 1) {
      const m = fx.app.addMovie(`Leftover Film ${String(i).padStart(2, "0")}`);
      const dl = fx.app.downloads.createDownload({
        itemId: m,
        episodeId: null,
        indexerId: null,
        downloadClientId: disabledClient.id,
        releaseTitle: `Leftover.Film.${String(i).padStart(2, "0")}.2020.2160p.UHD.BluRay.REMUX.TrueHD.Atmos.7.1-LONGNAME`,
        clientId: `disabled-hash-${String(i).padStart(2, "0")}`,
        category: "movies",
        status: "imported",
        size: 4096,
      }).id;
      fx.addMovieFile(m, `Leftover-${String(i)}/film.mkv`, { downloadId: dl });
      ids.push(m);
    }

    const preview = await fx.app.post("/movies/delete-files-selected", ticked(ids));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const confirmed = await fx.app.post("/movies/delete-files-selected/confirm", [
      named(ids),
      ["after", "stop"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    const cookie = flashCookie(confirmed) ?? "";
    expect(cookie.length).toBeLessThan(2048);
    const parsed = readFlash(cookie);
    expect(parsed?.message).toContain("and 57 more.");
    expect(parsed?.action?.label).toBe("Put back all");
  });
});

describe("get another release and daily search limit", () => {
  test("blocks releases, searches replacements, and supports both keep-files and delete-now with grouped undo", async () => {
    const fx = await setup();
    const m1 = fx.app.addMovie("Arrival", undefined, false);
    const m2 = fx.app.addMovie("Solaris", undefined, false);
    const d1 = fx.addDownload(m1, "Arrival.2020.1080p.BluRay-BAD", {
      clientId: "1111000000000000000000000000000000000001",
    });
    const d2 = fx.addDownload(m2, "Solaris.2020.1080p.BluRay-BAD", {
      clientId: "2222000000000000000000000000000000000002",
    });
    const f1 = fx.addMovieFile(m1, "Arrival/Arrival.mkv", { downloadId: d1 });
    const f2 = fx.addMovieFile(m2, "Solaris/Solaris.mkv", { downloadId: d2 });

    fx.setReleases((query) => {
      if (query.includes("Arrival")) {
        return [makeRelease("Arrival.2020.1080p.BluRay-GOOD", "good-1")];
      }
      if (query.includes("Solaris")) {
        return [makeRelease("Solaris.2020.1080p.BluRay-GOOD", "good-2")];
      }
      return [];
    });

    // Mode 1: keep files until replacements import (deleteNow omitted).
    const preview = await fx.app.post("/movies/delete-files-selected", ticked([m1, m2]));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const keepResp = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m1, m2]),
      ["after", "replace"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(keepResp.status).toBe(303);
    expect(said(keepResp)).toContain(
      "Blocked the current releases and started looking for other releases for 2 movies.",
    );
    expect(said(keepResp)).toContain("Grabbed 2 releases:");
    expect(existsSync(f1.filePath)).toBe(true);
    expect(existsSync(f2.filePath)).toBe(true);
    expect(fx.app.library.findItemById(m1)?.monitor).toBe(true);
    expect(fx.app.library.findItemById(m2)?.monitor).toBe(true);
    expect(
      createReleasesRepository(fx.app.db).isBlocklistCovered(
        "Arrival.2020.1080p.BluRay-BAD",
        "1111000000000000000000000000000000000001",
      ),
    ).toBe(true);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m1)).toHaveLength(1);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m2)).toHaveLength(1);

    // Mode 2: deleteNow = true deletes files immediately into a recycle group and grouped Put back undoes blocks & requests.
    const m3 = fx.app.addMovie("Dune");
    const m4 = fx.app.addMovie("Interstellar");
    const d3 = fx.addDownload(m3, "Dune.2020.1080p.BluRay-BAD", {
      clientId: "3333000000000000000000000000000000000003",
    });
    const d4 = fx.addDownload(m4, "Interstellar.2020.1080p.BluRay-BAD", {
      clientId: "4444000000000000000000000000000000000004",
    });
    const f3 = fx.addMovieFile(m3, "Dune/Dune.mkv", { downloadId: d3 });
    const f4 = fx.addMovieFile(m4, "Interstellar/Interstellar.mkv", { downloadId: d4 });
    fx.setReleases(() => []);

    const preview2 = await fx.app.post("/movies/delete-files-selected", ticked([m3, m4]));
    const snap2 = extractInputValue(await preview2.text(), "snapshot");
    const delNowResp = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([m3, m4]),
      ["after", "replace"],
      ["deleteNow", "true"],
      ["snapshot", snap2],
      ["intent", "confirm"],
    ]);

    expect(existsSync(f3.filePath)).toBe(false);
    expect(existsSync(f4.filePath)).toBe(false);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m3)).toHaveLength(1);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m4)).toHaveLength(1);

    const restoreHref = readFlash(flashCookie(delNowResp))?.action?.href ?? "";
    expect(restoreHref).toMatch(/^\/recycled\/group\/[\w-]+\/restore$/u);
    await fx.app.post(restoreHref);

    expect(existsSync(f3.filePath)).toBe(true);
    expect(existsSync(f4.filePath)).toBe(true);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m3)).toEqual([]);
    expect(createReplacementRequestsRepository(fx.app.db).listForItem(m4)).toEqual([]);
    expect(
      createReleasesRepository(fx.app.db).isBlocklistCovered(
        "Dune.2020.1080p.BluRay-BAD",
        "3333000000000000000000000000000000000003",
      ),
    ).toBe(false);
  });

  test("enforces the daily automatic item limit (50) and reports how many wait for regular searches", async () => {
    const fx = await setup();
    const total = BACKLOG_ITEM_LIMIT + 5;
    const ids: number[] = [];
    for (let i = 1; i <= total; i += 1) {
      const id = fx.app.addMovie(`Movie ${String(i).padStart(2, "0")}`);
      fx.addMovieFile(id, `Movie-${String(i)}/film.mkv`);
      ids.push(id);
    }
    fx.setReleases(() => []);

    const preview = await fx.app.post("/movies/delete-files-selected", ticked(ids));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const response = await fx.app.post("/movies/delete-files-selected/confirm", [
      named(ids),
      ["after", "replace"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(response.status).toBe(303);
    expect(fx.searchQueries).toHaveLength(BACKLOG_ITEM_LIMIT);
    expect(said(response)).toContain("5 wait for the regular searches.");
    // All 55 titles have open replacement requests so regular searches will pick up the remaining 5.
    const openCount = fx.app.db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM replacement_requests")
      .get()?.count;
    expect(openCount).toBe(total);

    // A second click the same day shares the daily cap: 0 queries sent, all wait for regular searches.
    const extra = fx.app.addMovie("Extra Film");
    fx.addMovieFile(extra, "Extra/film.mkv");
    const preview2 = await fx.app.post("/movies/delete-files-selected", ticked([extra]));
    const snap2 = extractInputValue(await preview2.text(), "snapshot");
    const second = await fx.app.post("/movies/delete-files-selected/confirm", [
      named([extra]),
      ["after", "replace"],
      ["snapshot", snap2],
      ["intent", "confirm"],
    ]);
    expect(fx.searchQueries).toHaveLength(BACKLOG_ITEM_LIMIT);
    expect(said(second)).toContain("1 waits for the regular searches.");
  });

  test("enforces the daily automatic grab limit (20) and counts multi-episode packs once", async () => {
    const fx = await setup();
    const total = BACKLOG_GRAB_LIMIT + 4;
    const ids: number[] = [];
    for (let i = 1; i <= total; i += 1) {
      const label = `Feature ${String(i).padStart(2, "0")}`;
      const id = fx.app.addMovie(label);
      fx.addMovieFile(id, `Feature-${String(i)}/film.mkv`);
      ids.push(id);
    }
    fx.setReleases((query) => {
      const match = /Feature \d{2}/u.exec(query);
      if (match === null) {
        return [];
      }
      const slug = match[0].replaceAll(" ", ".");
      return [makeRelease(`${slug}.2020.1080p.BluRay-NEW`, `guid-${slug}`)];
    });

    const preview = await fx.app.post("/movies/delete-files-selected", ticked(ids));
    const snapshot = extractInputValue(await preview.text(), "snapshot");
    const response = await fx.app.post("/movies/delete-files-selected/confirm", [
      named(ids),
      ["after", "replace"],
      ["snapshot", snapshot],
      ["intent", "confirm"],
    ]);

    expect(response.status).toBe(303);
    expect(fx.grabbedTitles).toHaveLength(BACKLOG_GRAB_LIMIT);
    expect(said(response)).toContain(`Grabbed ${String(BACKLOG_GRAB_LIMIT)} releases:`);
    expect(said(response)).toContain("4 wait for the regular searches.");
  });

  test("tracks daily budget for 6+ episode TV series, multi-version titles, backlogSearch, and expires old rows", async () => {
    const fx = await setup();
    // Multi-episode TV series (6+ episodes, partial search with 0 matches) still consumes the daily budget
    // even when search_outcomes stores no row.
    const show = fx.app.addSeries("Long Series");
    const season = fx.app.addSeason(show, 1);
    for (let ep = 1; ep <= 6; ep += 1) {
      const epId = fx.app.addEpisode({ seriesId: show, seasonId: season, number: ep });
      fx.addTvFile({ itemId: show, episodeIds: [epId] }, `Long Series/S01E0${String(ep)}.mkv`);
    }
    fx.setReleases(() => []);
    const tvPreview = await fx.app.post("/tv/delete-files-selected", ticked([show]));
    const tvSnap = extractInputValue(await tvPreview.text(), "snapshot");
    await fx.app.post("/tv/delete-files-selected/confirm", [
      named([show]),
      ["after", "replace"],
      ["snapshot", tvSnap],
      ["intent", "confirm"],
    ]);
    expect(fx.app.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM search_outcomes").get()?.c).toBe(0);
    expect(remainingDailySearchBudget(fx.app.db, "tv")).toEqual({
      items: BACKLOG_ITEM_LIMIT - 1,
      grabs: BACKLOG_GRAB_LIMIT,
    });

    // Multi-version movie with a second missing version triggers partial search in recordSearch yet still counts.
    const versioned = fx.app.addMovie("Versioned Film");
    fx.addMovieFile(versioned, "Versioned/film.mkv");
    createVersionsRepository(fx.app.db).add({ itemId: versioned, name: "4K", qualityProfileId: null });
    fx.setReleases((query) =>
      query.includes("Versioned Film") ? [makeRelease("Versioned.Film.2020.1080p.BluRay-NEW", "ver-new")] : [],
    );
    const verPreview = await fx.app.post("/movies/delete-files-selected", ticked([versioned]));
    const verSnap = extractInputValue(await verPreview.text(), "snapshot");
    await fx.app.post("/movies/delete-files-selected/confirm", [
      named([versioned]),
      ["after", "replace"],
      ["snapshot", verSnap],
      ["intent", "confirm"],
    ]);
    expect(remainingDailySearchBudget(fx.app.db, "movies")).toEqual({
      items: BACKLOG_ITEM_LIMIT - 1,
      grabs: BACKLOG_GRAB_LIMIT - 1,
    });

    // Rows older than 24h do not count against today's budget, and rows older than 48h are pruned on write.
    const now = Date.now();
    recordDailySearchUsage(fx.app.db, [{ module: "tv", itemId: 9001, grabs: 3 }], now - 49 * 60 * 60 * 1000);
    recordDailySearchUsage(fx.app.db, [{ module: "tv", itemId: 9002, grabs: 2 }], now - 25 * 60 * 60 * 1000);
    expect(remainingDailySearchBudget(fx.app.db, "tv", now)).toEqual({
      items: BACKLOG_ITEM_LIMIT - 1,
      grabs: BACKLOG_GRAB_LIMIT,
    });
    recordDailySearchUsage(fx.app.db, [{ module: "tv", itemId: 9003, grabs: 1 }], now);
    expect(
      fx.app.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM daily_search_usage WHERE item_id = 9001").get()?.c,
    ).toBe(0);
    expect(remainingDailySearchBudget(fx.app.db, "tv", now)).toEqual({
      items: BACKLOG_ITEM_LIMIT - 2,
      grabs: BACKLOG_GRAB_LIMIT - 1,
    });

    // Automatic backlogSearch also records its searches and grabs into daily_search_usage.
    const fx2 = await setup();
    fx2.app.addMovie("Backlog Film");
    fx2.setReleases((query) =>
      query.includes("Backlog Film") ? [makeRelease("Backlog.Film.2020.1080p.BluRay-NEW", "backlog-new")] : [],
    );
    const logger = createLogger({ level: "error", sink: discardLogLine });
    await createJobHandlers("movies").backlogSearch({
      db: fx2.app.db,
      logger,
      settings: fx2.app.settings,
      library: fx2.app.library,
      indexers: fx2.app.indexers,
      releases: fx2.app.releases,
      metadata: createTmdbClient({ db: fx2.app.db, settings: fx2.app.settings, logger }),
      downloadsService: fx2.app.downloadsService,
      grabDecision: testGrabDecision(fx2.app.db, fx2.app.indexers),
      seenReleases: createSeenReleases(fx2.app.db),
    });
    expect(remainingDailySearchBudget(fx2.app.db, "movies")).toEqual({
      items: BACKLOG_ITEM_LIMIT - 1,
      grabs: BACKLOG_GRAB_LIMIT - 1,
    });
  });
});
