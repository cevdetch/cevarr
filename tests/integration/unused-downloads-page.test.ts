import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger } from "../../src/core";
import { encodeDeleteSnapshot } from "../../src/core/downloads/unused-actions";
import { unusedEntryKey } from "../../src/core/downloads/unused-kept";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { readFlash } from "../../src/ui/flash";
import { startFakeClient } from "../fixtures/download-client";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";
import { startFakeSabnzbd } from "../fixtures/sabnzbd";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- stop test servers before closing DB
    await cleanup();
  }
});

const OLD_UNIX_S = Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000);
const OLD_DATE = new Date(OLD_UNIX_S * 1000);

function writeOldFile(filePath: string, bytes = 2048): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.alloc(bytes, 0x78));
  utimesSync(filePath, OLD_DATE, OLD_DATE);
}

describe("GET /queue/unused page", () => {
  test("lists unused downloads from qBittorrent and SABnzbd, filters by reason, escapes special characters once, and leaves nothing ticked", async () => {
    const app = await bootLibraryApp();
    app.app.use(
      downloadsRoutes({
        logger: createLogger({ level: "error", sink: discardLogLine }),
        settings: app.settings,
        library: app.library,
        downloads: app.downloads,
        downloadsService: app.downloadsService,
      }),
    );
    const qbit = startFakeClient();
    const sab = startFakeSabnzbd();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-page-"));
    cleanups.push(async () => {
      await qbit.stop();
      await sab.stop();
      app.close();
      rmSync(root, { recursive: true, force: true });
    });

    const moviesLib = path.join(root, "lib-movies");
    const tvLib = path.join(root, "lib-tv");
    const qbitDir = path.join(root, "qbit-dl");
    const sabDir = path.join(root, "sab-dl");
    mkdirSync(moviesLib, { recursive: true });
    mkdirSync(tvLib, { recursive: true });
    mkdirSync(path.join(qbitDir, "movies"), { recursive: true });
    mkdirSync(path.join(qbitDir, "tv"), { recursive: true });
    mkdirSync(path.join(sabDir, "movies"), { recursive: true });

    app.library.addRootFolder("movies", moviesLib);
    app.library.addRootFolder("tv", tvLib);

    const qbitClient = app.downloads.createDownloadClient({
      name: `QBit & "Main"`,
      type: "qbittorrent",
      baseUrl: qbit.url,
      username: "admin",
      password: "secret",
      categoryMap: [
        { module: "movies", category: "movies" },
        { module: "tv", category: "tv" },
      ],
      pathMapping: [{ remote: "/qbit", local: qbitDir }],
      enabled: true,
    });
    app.downloads.createDownloadClient({
      name: "SABnzbd",
      type: "sabnzbd",
      baseUrl: sab.url,
      username: "",
      password: sab.key,
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/sab", local: sabDir }],
      enabled: true,
    });

    // Unused qBit torrent with special characters
    const unusedPath = path.join(qbitDir, "movies", `Tom & "Jerry" <script>`, "film.mkv");
    writeOldFile(unusedPath, 4096);
    qbit.torrents.set("h1", {
      hash: "h1",
      name: `Tom & "Jerry" <script>`,
      state: "uploading",
      progress: 1,
      ratio: 2.5,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: `/qbit/movies/Tom & "Jerry" <script>`,
      category: "movies",
    });

    // Library copy in qBit
    const copyPath = path.join(qbitDir, "movies", "CopiedFilm", "film.mkv");
    const copyLibPath = path.join(moviesLib, "CopiedFilm", "film.mkv");
    writeOldFile(copyPath, 3072);
    writeOldFile(copyLibPath, 3072);
    const movieId = app.addMovie("Copied Film");
    const dl = app.downloads.createDownload({
      itemId: movieId,
      episodeId: null,
      indexerId: null,
      downloadClientId: qbitClient.id,
      clientId: "h2",
      releaseTitle: "CopiedFilm",
      category: "movies",
      status: "imported",
      size: 3072,
    });
    app.db
      .query(
        `INSERT INTO media_files (item_id, path, relative_path, size, quality, source_download_id, imported_at)
         VALUES (?, ?, 'film.mkv', 3072, '1080p', ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(movieId, copyLibPath, dl.id);
    qbit.torrents.set("h2", {
      hash: "h2",
      name: "CopiedFilm",
      state: "uploading",
      progress: 1,
      ratio: 1.25,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: "/qbit/movies/CopiedFilm",
      category: "movies",
    });

    // Partly used season pack with & in title
    const packEp1 = path.join(qbitDir, "tv", "ShowPack", "S01E01.mkv");
    const packEp2 = path.join(qbitDir, "tv", "ShowPack", "S01E02.mkv");
    writeOldFile(packEp1, 2048);
    writeOldFile(packEp2, 1024);
    const libEp1 = path.join(tvLib, "Law & Order", "S01E01.mkv");
    mkdirSync(path.dirname(libEp1), { recursive: true });
    linkSync(packEp1, libEp1);
    const seriesId = app.addSeries(`Law & "Order"`);
    app.addFile(seriesId, "S01E01.mkv", { path: libEp1 });
    qbit.torrents.set("h3", {
      hash: "h3",
      name: "ShowPack",
      state: "uploading",
      progress: 1,
      ratio: 0.5,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/tv",
      content_path: "/qbit/tv/ShowPack",
      category: "tv",
    });

    // Completed SABnzbd job (unused, no ratio)
    const sabFile = path.join(sabDir, "movies", "Usenet.Movie.2024", "movie.mkv");
    writeOldFile(sabFile, 5120);
    sab.history.push({
      nzo_id: "sab-1",
      name: "Usenet.Movie.2024",
      category: "movies",
      status: "Completed",
      storage: "/sab/movies/Usenet.Movie.2024/movie.mkv",
      bytes: 5120,
      completed: OLD_UNIX_S,
    });

    // Leftover folder in qBit dir
    const leftoverDir = path.join(qbitDir, "movies", "OldLeftover");
    writeOldFile(path.join(leftoverDir, "leftover.mkv"), 1536);
    utimesSync(leftoverDir, OLD_DATE, OLD_DATE);

    // Queue page links to /queue/unused
    const queue = await app.get("/queue");
    expect(queue.status).toBe(200);
    expect(queue.html).toContain('href="/queue/unused"');

    // Main unused page
    const page = await app.get("/queue/unused");
    expect(page.status).toBe(200);
    expect(page.html).toContain("5 unused downloads");
    expect(page.html).toContain("Nothing in the library uses it");
    expect(page.html).toContain("The library has its own copy");
    expect(page.html).toContain("Partly used");
    expect(page.html).toContain("No longer in the client");
    expect(page.html).toContain("Usenet.Movie.2024");
    expect(page.html).toContain("2.50");
    expect(page.html).toContain("OldLeftover");
    // Escaped once — no raw <script> and no double-escaped entities
    expect(page.html).toContain("Tom &amp; &quot;Jerry&quot; &lt;script&gt;");
    expect(page.html).toContain("QBit &amp; &quot;Main&quot;");
    expect(page.html).toContain("Law &amp; &quot;Order&quot; (1 file)");
    expect(page.html).not.toContain("<script></strong>");
    expect(page.html).not.toContain("&amp;amp;");
    expect(page.html).not.toContain("&amp;quot;");
    // Step 2 has checkboxes (none ticked by default), Delete selected, Keep, and Import — no nested forms
    const mainMatch = /<main\b[^>]*>(?<content>[\s\S]*?)<\/main>/u.exec(page.html);
    const mainHtml = mainMatch?.groups?.content ?? "";
    expect(mainHtml).not.toBe("");
    expect(mainHtml).toContain('type="checkbox"');
    expect(mainHtml).not.toMatch(/type="checkbox"[^>]*\bchecked\b/u);
    expect(mainHtml).toContain("Delete selected");
    expect(mainHtml).toContain('action="/queue/unused/delete"');
    expect(mainHtml).toContain('action="/queue/unused/keep"');
    expect(mainHtml).toContain("/queue/unused/import?key=");
    // No nested <form> inside <form>: the bulk form closes immediately before the table
    expect(mainHtml).toContain(
      '<form id="unused-bulk" method="post" action="/queue/unused/delete"><input type="hidden" name="reason" value="all"/></form>',
    );

    // Filter chips work without JS
    const onlyLeftover = await app.get("/queue/unused?reason=leftover");
    expect(onlyLeftover.status).toBe(200);
    expect(onlyLeftover.html).toContain("OldLeftover");
    expect(onlyLeftover.html).not.toContain("CopiedFilm");

    const invalidFilter = await app.get("/queue/unused?reason=unknown");
    expect(invalidFilter.status).toBe(200);
    expect(invalidFilter.html).toContain("CopiedFilm");
    expect(invalidFilter.html).toContain("OldLeftover");
  });

  test("renders empty state without clients, absent-disk alert, and unreachable-client alert", async () => {
    const app = await bootLibraryApp();
    app.app.use(
      downloadsRoutes({
        logger: createLogger({ level: "error", sink: discardLogLine }),
        settings: app.settings,
        library: app.library,
        downloads: app.downloads,
        downloadsService: app.downloadsService,
      }),
    );
    const qbit = startFakeClient();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-alerts-"));
    cleanups.push(async () => {
      await qbit.stop();
      app.close();
      rmSync(root, { recursive: true, force: true });
    });

    const noClients = await app.get("/queue/unused");
    expect(noClients.status).toBe(200);
    expect(noClients.html).toContain("No download client is enabled");
    expect(noClients.html).toContain('href="/settings?section=download-clients"');
    const settingsPage = await app.get("/settings?section=download-clients");
    expect(settingsPage.status).toBe(200);
    expect(settingsPage.html).toContain("Download clients");

    // Add unreachable client
    app.downloads.createDownloadClient({
      name: "Offline Client",
      type: "qbittorrent",
      baseUrl: qbit.url,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/qbit", local: root }],
      enabled: true,
    });
    qbit.reachable = false;

    const down = await app.get("/queue/unused");
    expect(down.status).toBe(200);
    expect(down.html).toContain("A download client did not answer");
    expect(down.html).toContain("Offline Client");

    // Unmounted library root stops judging completely
    const emptyLib = path.join(root, "unmounted-lib");
    mkdirSync(emptyLib, { recursive: true });
    app.library.addRootFolder("movies", emptyLib);
    const movieId = app.addMovie("Gone Movie");
    app.addFile(movieId, "movie.mkv", { path: path.join(emptyLib, "Gone Movie", "movie.mkv") });

    const absent = await app.get("/queue/unused");
    expect(absent.status).toBe(200);
    expect(absent.html).toContain("A library disk looks disconnected");
    expect(absent.html).toContain(emptyLib);
    expect(absent.html).not.toContain("Delete selected");

    // Rule 6: POST delete and POST confirm both refuse when a library disk looks absent
    const refuseDelete = await app.post("/queue/unused/delete", [["keys", "client:1:h1"]]);
    expect(refuseDelete.status).toBe(303);
    expect(flashOf(refuseDelete)).toContain("disconnected");
    const refuseConfirm = await app.post("/queue/unused/delete/confirm", [
      ["snapshots", encodeDeleteSnapshot({ key: "client:1:h1", reason: "unused", usedFileCount: 0 })],
    ]);
    expect(refuseConfirm.status).toBe(303);
    expect(flashOf(refuseConfirm)).toContain("disconnected");
  });

  test("keeps and unhides entries, confirms and executes deletions with Rule 5 re-check, and protects in-place files", async () => {
    const app = await bootLibraryApp();
    app.app.use(
      downloadsRoutes({
        logger: createLogger({ level: "error", sink: discardLogLine }),
        settings: app.settings,
        library: app.library,
        downloads: app.downloads,
        downloadsService: app.downloadsService,
      }),
    );
    const qbit = startFakeClient();
    const sab = startFakeSabnzbd();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-actions-page-"));
    cleanups.push(async () => {
      await qbit.stop();
      await sab.stop();
      app.close();
      rmSync(root, { recursive: true, force: true });
    });

    const moviesLib = path.join(root, "lib-movies");
    const qbitDir = path.join(root, "qbit-dl");
    const sabDir = path.join(root, "sab-dl");
    mkdirSync(path.join(qbitDir, "movies"), { recursive: true });
    mkdirSync(path.join(sabDir, "movies"), { recursive: true });
    mkdirSync(moviesLib, { recursive: true });
    app.library.addRootFolder("movies", moviesLib);

    const qbitClient = app.downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: qbit.url,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/qbit", local: qbitDir }],
      enabled: true,
    });
    const sabClient = app.downloads.createDownloadClient({
      name: "SAB",
      type: "sabnzbd",
      baseUrl: sab.url,
      username: "",
      password: sab.key,
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/sab", local: sabDir }],
      enabled: true,
    });

    // 1. Unused qBit torrent (will be kept, then shown again, then deleted)
    const keepTargetFile = path.join(qbitDir, "movies", "KeepAndDelete", "movie.mkv");
    writeOldFile(keepTargetFile, 4096);
    qbit.torrents.set("h-keep", {
      hash: "h-keep",
      name: "KeepAndDelete",
      state: "uploading",
      progress: 1,
      ratio: 1,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: "/qbit/movies/KeepAndDelete",
      category: "movies",
    });

    // 2. Unused qBit torrent that gets imported WHILE confirmation page is open (Rule 5 -> survives!)
    const racingFile = path.join(qbitDir, "movies", "RacingMovie", "racing.mkv");
    writeOldFile(racingFile, 4096);
    qbit.torrents.set("h-race", {
      hash: "h-race",
      name: "RacingMovie",
      state: "uploading",
      progress: 1,
      ratio: 1,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: "/qbit/movies/RacingMovie",
      category: "movies",
    });

    // 3. SABnzbd job (deletion removes job AND completed files on disk)
    const sabFile = path.join(sabDir, "movies", "OldUsenet", "film.mkv");
    writeOldFile(sabFile, 2048);
    sab.history.push({
      nzo_id: "sab-del-1",
      name: "OldUsenet",
      category: "movies",
      status: "Completed",
      storage: "/sab/movies/OldUsenet/film.mkv",
      bytes: 2048,
      completed: OLD_UNIX_S,
    });

    // 4. Leftover folder
    const leftoverDir = path.join(qbitDir, "movies", "StrayFolder");
    writeOldFile(path.join(leftoverDir, "old.mkv"), 1024);
    utimesSync(leftoverDir, OLD_DATE, OLD_DATE);

    // 5. Partly-used in-place folder (library file lives directly inside the download folder -> never deletable!)
    const inPlaceDir = path.join(qbitDir, "movies", "InPlacePack");
    const inPlaceUsedFile = path.join(inPlaceDir, "used.mkv");
    const inPlaceExtraFile = path.join(inPlaceDir, "extra.mkv");
    writeOldFile(inPlaceUsedFile, 2048);
    writeOldFile(inPlaceExtraFile, 1024);
    const inPlaceMovie = app.addMovie("InPlace Movie");
    app.addFile(inPlaceMovie, "used.mkv", { path: inPlaceUsedFile });
    qbit.torrents.set("h-inplace", {
      hash: "h-inplace",
      name: "InPlacePack",
      state: "uploading",
      progress: 1,
      ratio: 1,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: "/qbit/movies/InPlacePack",
      category: "movies",
    });

    const keepKey = unusedEntryKey({ kind: "client", clientId: qbitClient.id, externalId: "h-keep", path: "" });
    const raceKey = unusedEntryKey({ kind: "client", clientId: qbitClient.id, externalId: "h-race", path: "" });
    const sabKey = unusedEntryKey({ kind: "client", clientId: sabClient.id, externalId: "sab-del-1", path: "" });
    const leftoverKey = unusedEntryKey({ kind: "leftover", clientId: null, externalId: null, path: leftoverDir });
    const inPlaceKey = unusedEntryKey({ kind: "client", clientId: qbitClient.id, externalId: "h-inplace", path: "" });

    // In-place entry has NO checkbox; Keep hides entry; Kept chip shows it; Show again restores it
    const initial = await app.get("/queue/unused");
    expect(initial.html).toContain("Library file in place");
    expect(initial.html).not.toContain(`name="keys" value="${inPlaceKey}"`);

    const keepRes = await app.post("/queue/unused/keep", [
      ["key", keepKey],
      ["reason", "all"],
    ]);
    expect(keepRes.status).toBe(303);
    expect(flashOf(keepRes)).toContain("Kept");

    const afterKeep = await app.get("/queue/unused");
    expect(afterKeep.html).not.toContain("KeepAndDelete");
    expect(afterKeep.html).toContain("Kept");

    const keptTab = await app.get("/queue/unused?reason=kept");
    expect(keptTab.status).toBe(200);
    expect(keptTab.html).toContain("KeepAndDelete");
    expect(keptTab.html).toContain("Show again");

    const unkeepRes = await app.post("/queue/unused/unkeep", [["key", keepKey]]);
    expect(unkeepRes.status).toBe(303);
    const afterUnkeep = await app.get("/queue/unused");
    expect(afterUnkeep.html).toContain("KeepAndDelete");

    // Empty delete selection flashes info
    const emptyDel = await app.post("/queue/unused/delete", [["reason", "all"]]);
    expect(emptyDel.status).toBe(303);
    expect(flashOf(emptyDel)).toContain("Nothing was selected");

    // Confirmation page warns about finality and seeding, and leaves out inPlaceKey
    const confirmPage = await app.post("/queue/unused/delete", [
      ["keys", keepKey],
      ["keys", raceKey],
      ["keys", sabKey],
      ["keys", leftoverKey],
      ["keys", inPlaceKey],
    ]);
    expect(confirmPage.status).toBe(200);
    const confirmHtml = await confirmPage.text();
    expect(confirmHtml).toContain("This deletion is final");
    expect(confirmHtml).toContain("seeding stops");
    expect(confirmHtml).toContain("KeepAndDelete");
    expect(confirmHtml).toContain("RacingMovie");
    expect(confirmHtml).toContain("OldUsenet");
    expect(confirmHtml).toContain("StrayFolder");
    expect(confirmHtml).not.toContain("InPlacePack");

    // Simulate RacingMovie being imported via hardlink BEFORE the user clicks "Delete permanently"
    const racingLibFile = path.join(moviesLib, "RacingMovie", "racing.mkv");
    mkdirSync(path.dirname(racingLibFile), { recursive: true });
    linkSync(racingFile, racingLibFile);
    const racingMovie = app.addMovie("Racing Movie");
    app.addFile(racingMovie, "racing.mkv", { path: racingLibFile });

    // Confirm deletion (including a forged inPlaceKey snapshot!)
    const doneRes = await app.post("/queue/unused/delete/confirm", [
      ["back", "/queue/unused"],
      ["snapshots", encodeDeleteSnapshot({ key: keepKey, reason: "unused", usedFileCount: 0 })],
      ["snapshots", encodeDeleteSnapshot({ key: raceKey, reason: "unused", usedFileCount: 0 })],
      ["snapshots", encodeDeleteSnapshot({ key: sabKey, reason: "unused", usedFileCount: 0 })],
      ["snapshots", encodeDeleteSnapshot({ key: leftoverKey, reason: "leftover", usedFileCount: 0 })],
      ["snapshots", encodeDeleteSnapshot({ key: inPlaceKey, reason: "partly_used", usedFileCount: 1 })],
    ]);
    expect(doneRes.status).toBe(303);
    const doneFlash = flashOf(doneRes);
    expect(doneFlash).toContain("Deleted 3 unused downloads");
    expect(doneFlash).toContain("Kept 2 downloads");

    // Verify exact outcomes: 3 deleted, 2 survived!
    expect(qbit.deletedFiles).toContain("h-keep");
    expect(qbit.torrents.has("h-keep")).toBe(false);
    expect(qbit.torrents.has("h-race")).toBe(true);
    expect(qbit.torrents.has("h-inplace")).toBe(true);
    expect(existsSync(inPlaceUsedFile)).toBe(true);
    expect(sab.history).toHaveLength(0);
    expect(existsSync(sabFile)).toBe(false);
    expect(existsSync(leftoverDir)).toBe(false);
  });

  test("imports an unused download into a library title through the existing item import page", async () => {
    const app = await bootLibraryApp({ modules: ["movies"] });
    app.app.use(
      downloadsRoutes({
        logger: createLogger({ level: "error", sink: discardLogLine }),
        settings: app.settings,
        library: app.library,
        downloads: app.downloads,
        downloadsService: app.downloadsService,
      }),
    );
    const qbit = startFakeClient();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-import-"));
    cleanups.push(async () => {
      await qbit.stop();
      app.close();
      rmSync(root, { recursive: true, force: true });
    });

    const moviesLib = path.join(root, "lib-movies");
    const qbitDir = path.join(root, "qbit-dl");
    mkdirSync(moviesLib, { recursive: true });
    mkdirSync(path.join(qbitDir, "movies"), { recursive: true });
    app.library.addRootFolder("movies", moviesLib);
    app.settings.set("imports.mode", "hardlink");

    const qbitClient = app.downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: qbit.url,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/qbit", local: qbitDir }],
      enabled: true,
    });

    const dlFolder = path.join(qbitDir, "movies", "Dune.2021.1080p.BluRay");
    const dlFile = path.join(dlFolder, "Dune.2021.1080p.BluRay.mkv");
    writeOldFile(dlFile, 4096);
    qbit.torrents.set("h-dune", {
      hash: "h-dune",
      name: "Dune.2021.1080p.BluRay",
      state: "uploading",
      progress: 1,
      ratio: 2,
      completion_on: OLD_UNIX_S,
      save_path: "/qbit/movies",
      content_path: "/qbit/movies/Dune.2021.1080p.BluRay",
      category: "movies",
    });

    const movieId = app.addMovie("Dune");
    const entryKey = unusedEntryKey({ kind: "client", clientId: qbitClient.id, externalId: "h-dune", path: dlFolder });

    // Pick title on /queue/unused/import
    const picker = await app.get(`/queue/unused/import?key=${encodeURIComponent(entryKey)}&q=Dune`);
    expect(picker.status).toBe(200);
    expect(picker.html).toContain("Dune.2021.1080p.BluRay");
    const expectedImportUrl = `/movies/${String(movieId)}/import?unused=${encodeURIComponent(entryKey)}`;
    expect(picker.html).toContain(expectedImportUrl);

    // Existing item import page renders pre-filled form
    const importForm = await app.get(expectedImportUrl);
    expect(importForm.status).toBe(200);
    expect(importForm.html).toContain("Manual import — Dune");
    expect(importForm.html).toContain(dlFolder);

    // Path traversal outside download folder is refused (Rule 8)
    const outsideAttempt = await app.post(`/movies/${String(movieId)}/import`, [
      ["unusedKey", entryKey],
      ["sourcePath", root],
    ]);
    expect(outsideAttempt.status).toBe(400);

    // Submitting valid form imports the file into the library
    const submitImport = await app.post(`/movies/${String(movieId)}/import`, [
      ["unusedKey", entryKey],
      ["sourcePath", dlFolder],
    ]);
    expect(submitImport.status).toBe(303);
    expect(readFlash(submitImport.headers.get("set-cookie"))?.message).toContain('Imported "Dune"');

    // Now the library uses the hardlinked file -> /queue/unused no longer lists it!
    const afterImport = await app.get("/queue/unused");
    expect(afterImport.status).toBe(200);
    expect(afterImport.html).toContain("No unused downloads");
    expect(afterImport.html).not.toContain("Dune.2021.1080p.BluRay");
  });

  test("lists 1,000 downloads without blocking concurrent requests to other pages", async () => {
    const app = await bootLibraryApp();
    app.app.use(
      downloadsRoutes({
        logger: createLogger({ level: "error", sink: discardLogLine }),
        settings: app.settings,
        library: app.library,
        downloads: app.downloads,
        downloadsService: app.downloadsService,
      }),
    );
    const qbit = startFakeClient();
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-1000-"));
    cleanups.push(async () => {
      await qbit.stop();
      app.close();
      rmSync(root, { recursive: true, force: true });
    });

    const dlMovies = path.join(root, "movies");
    mkdirSync(dlMovies, { recursive: true });
    app.downloads.createDownloadClient({
      name: "Bulk qBit",
      type: "qbittorrent",
      baseUrl: qbit.url,
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: root }],
      enabled: true,
    });

    for (let index = 0; index < 1000; index += 1) {
      const name = `BulkMovie-${String(index).padStart(4, "0")}.mkv`;
      const filePath = path.join(dlMovies, name);
      writeFileSync(filePath, "x");
      qbit.torrents.set(`hash-${String(index)}`, {
        hash: `hash-${String(index)}`,
        name,
        state: "uploading",
        progress: 1,
        ratio: 1,
        completion_on: OLD_UNIX_S,
        save_path: "/dl/movies",
        content_path: `/dl/movies/${name}`,
        category: "movies",
      });
    }

    const unusedPromise = app.get("/queue/unused");
    const helpStart = performance.now();
    const helpPages = await Promise.all([app.get("/help"), app.get("/help"), app.get("/help")]);
    const helpElapsedMs = performance.now() - helpStart;
    const unused = await unusedPromise;

    for (const help of helpPages) {
      expect(help.status).toBe(200);
    }
    expect(helpElapsedMs).toBeLessThan(2000);
    expect(unused.status).toBe(200);
    expect(unused.html).toContain("1000 unused downloads");
    expect(unused.html).toContain("BulkMovie-0000.mkv");
    expect(unused.html).toContain("BulkMovie-0999.mkv");
  });
});
