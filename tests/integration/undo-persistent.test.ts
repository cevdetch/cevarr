/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createMediaFilesRepository,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSettingsService,
  createSeenReleases,
  loadConfig,
  runMigrations,
  type Logger,
  type DownloadService,
} from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { registerSnapshot, setSnapshotCreatedAtForTests, takeSnapshot } from "../../src/core/undo";
import { ALL_MODULES } from "../../src/modules";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

interface FakeAdapterCalls {
  readonly resumed: string[];
  readonly paused: string[];
}

function fakeDownloadsService(calls: FakeAdapterCalls, failClient = false): DownloadService {
  const adapter = {
    login: async (): Promise<void> => {
      if (failClient) throw new Error("client unreachable");
    },
    pauseTorrent: async (hash: string): Promise<void> => {
      calls.paused.push(hash);
    },
    resumeTorrent: async (hash: string): Promise<void> => {
      calls.resumed.push(hash);
    },
  };
  return {
    clientAdapter: () => adapter as never,
    retryDownload: async (): Promise<{
      grabbed: boolean;
      releaseTitle: string | null;
      reason: string | null;
    }> => ({
      grabbed: false,
      releaseTitle: null,
      reason: null,
    }),
  } as unknown as DownloadService;
}

function flashMessageFromCookie(setCookie: string): { type: string; message: string } {
  const cookiePart = setCookie.split(";")[0] ?? "";
  const decoded = decodeURIComponent(cookiePart);
  const value = decoded.slice(decoded.indexOf("=") + 1);
  return JSON.parse(value) as { type: string; message: string };
}

function bootAll(options?: {
  readonly downloadsService?: DownloadService;
  readonly omitDownloadsServiceFromShell?: boolean;
}): { app: ReturnType<typeof createApp>; db: Database } {
  const database = createTestDatabase("cevarr-undo-persistent-");
  const { db } = database;
  databases.push(db);
  const logger = quietLogger();
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
    { key: "downloads.defaultClient", default: "1" },
  ]);
  runMigrations(db, loadCoreMigrations());
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: ["tv", "movies"],
  });
  const config = loadConfig({ cwd: database.directory, env: { CEVARR_DATA_DIR: "." } });
  const metadata = createTmdbClient({ db, settings, logger });
  const library = createLibraryRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService =
    options?.downloadsService ??
    createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
    });
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      ...(options?.omitDownloadsServiceFromShell === true ? {} : { downloadsService }),
      metadata,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  app.use(
    downloadsRoutes({
      logger,
      settings,
      library,
      downloads,
      downloadsService,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(
      manifest.routes({
        db,
        grabDecision: testGrabDecision(db),
        config,
        logger,
        settings,
        metadata,
        library,
        indexers,
        releases,
        downloads,
        downloadsService,
        importPipeline,
        seenReleases: createSeenReleases(db),
      }),
    );
  }
  return { app, db };
}

function seedBlocklistEntry(db: Database): { id: number; releaseTitle: string } {
  const releases = createReleasesRepository(db);
  releases.addToBlocklist({
    itemId: null,
    releaseTitle: "Undo Blocklist Release",
    indexerId: null,
    reason: "Test",
  });
  const [entry] = releases.listBlocklist();
  if (entry === undefined) throw new Error("expected blocklist entry");
  return { id: entry.id, releaseTitle: entry.release_title };
}

function seedDownload(db: Database): { id: number; releaseTitle: string } {
  const downloads = createDownloadRepository(db);
  downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const download = downloads.createDownload({
    itemId: null,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: "Undo Download Release",
    clientId: "hash-undo",
    category: "cevarr",
    status: "grabbed",
    size: 0,
  });
  return { id: download.id, releaseTitle: download.releaseTitle };
}

function undoTokenFromCookie(setCookie: string): string {
  // eslint-disable-next-line prefer-destructuring
  const cookiePart = setCookie.split(";")[0] ?? "";
  const decoded = decodeURIComponent(cookiePart);
  const match = /undo\/(?<token>[^";\s]+)/u.exec(decoded);
  if (match === null || match.groups === undefined || match.groups.token === undefined) {
    throw new Error("expected undo token in flash cookie");
  }
  return match.groups.token;
}

describe("undo of a removal", () => {
  test("a movie keeps its file and profile, and is not wanted again", async () => {
    const { app, db } = bootAll();
    const library = createLibraryRepository(db);
    const releases = createReleasesRepository(db);
    const files = createMediaFilesRepository(db);
    const { id } = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "Kept",
      sortTitle: "Kept",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "kept",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
      status: "available",
    });
    releases.setItemQualityProfile(id, 2);
    files.createMediaFile({
      itemId: id,
      path: "/movies/Kept.1080p.BluRay.mkv",
      relativePath: "Kept.1080p.BluRay.mkv",
      size: 1,
      quality: "1080p BluRay",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });

    const deleted = await app.handle(
      new Request(`http://localhost/movies/${String(id)}/delete`, {
        method: "POST",
        body: new URLSearchParams(),
      }),
    );
    expect(library.findItemById(id)).toBeNull();
    const token = undoTokenFromCookie(deleted.headers.get("set-cookie") ?? "");
    const undone = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );

    expect(undone.headers.get("location")).toBe(`/movies/${String(id)}`);
    expect(files.findMediaFilesByItem(id)).toHaveLength(1);
    expect(releases.findItemQualityProfile(id)?.id).toBe(2);
    expect(testGrabDecision(db).wantedTargets(id)).toEqual([]);
  });
});

describe("undo persistent safety net", () => {
  test("TTL expiry: snapshot disappears from store and undo returns 410", async () => {
    const { app } = bootAll();
    const token = registerSnapshot({
      kind: "blocklist",
      entries: [{ itemId: null, releaseTitle: "Expired Entry", indexerId: null, reason: "Test" }],
    });

    expect(setSnapshotCreatedAtForTests(token, Date.now() - 20 * 60_000)).toBe(true);
    expect(takeSnapshot(token)).toBeUndefined();

    const response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(response.status).toBe(410);
  });

  test("blocklist remove undo restores the entry", async () => {
    const { app, db } = bootAll();
    const { id, releaseTitle } = seedBlocklistEntry(db);

    const response = await app.handle(
      new Request(`http://localhost/settings/blocklist/${String(id)}/remove`, {
        method: "POST",
      }),
    );
    expect(response.status).toBe(303);

    const releases = createReleasesRepository(db);
    expect(releases.isBlocklisted(releaseTitle)).toBe(false);

    const token = undoTokenFromCookie(response.headers.get("set-cookie") ?? "");

    const undo = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
      { headers: { cookie: response.headers.get("set-cookie") ?? "" } },
    );
    expect(undo.status).toBe(303);
    expect(releases.isBlocklisted(releaseTitle)).toBe(true);
  });

  test("queue pause undo restores previous status", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);
    expect(pause.headers.get("location")).toBe("/queue");

    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("paused");

    const token = undoTokenFromCookie(pause.headers.get("set-cookie") ?? "");

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("grabbed");
    expect(calls.resumed).toContain("hash-undo");
  });

  test("queue resume undo restores previous status", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);

    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "paused" });

    const resume: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);
    expect(resume.headers.get("location")).toBe("/queue");
    expect(downloads.findDownload(id)?.status).toBe("downloading");

    const token = undoTokenFromCookie(resume.headers.get("set-cookie") ?? "");

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("paused");
    expect(calls.paused).toContain("hash-undo");
  });

  test("queue undo band survives the flash cookie expiring", async () => {
    const { app, db } = bootAll();
    const { id, releaseTitle } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);
    expect(pause.headers.get("location")).toBe("/queue");

    const setCookie = pause.headers.get("set-cookie") ?? "";
    const token = undoTokenFromCookie(setCookie);

    const withFlash = await app.handle(
      new Request("http://localhost/queue", { headers: { cookie: setCookie } }),
    );
    expect(withFlash.status).toBe(200);
    const withFlashHtml = await withFlash.text();

    const withoutFlash = await app.handle(new Request("http://localhost/queue"));
    expect(withoutFlash.status).toBe(200);
    const withoutFlashHtml = await withoutFlash.text();

    for (const html of [withFlashHtml, withoutFlashHtml]) {
      expect(html).toContain("Recent queue changes");
      expect(html).toContain(releaseTitle);
      expect(html).toContain("expires in 15 minutes");
      expect(html).toContain(`/undo/${token}`);
    }

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("grabbed");
  });

  test("queue undo band hides expired download snapshots", async () => {
    const { app } = bootAll();
    const token = registerSnapshot({
      kind: "download",
      downloadId: 1,
      releaseTitle: "Expired Queue Release",
      previousStatus: "grabbed",
      action: "removed",
    });
    expect(setSnapshotCreatedAtForTests(token, Date.now() - 20 * 60_000)).toBe(true);

    const response = await app.handle(new Request("http://localhost/queue"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("Expired Queue Release");
  });

  test("Recently deleted page lists a snapshot with an Undo action", async () => {
    const { app } = bootAll();
    registerSnapshot({
      kind: "blocklist",
      entries: [
        { itemId: null, releaseTitle: "Recently Deleted Entry", indexerId: null, reason: "Test" },
      ],
    });

    const response = await app.handle(new Request("http://localhost/recently-deleted"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Recently Deleted Entry");
    expect(html).toContain("Undo");
    expect(html).toMatch(/\/undo\//u);
  });

  test("queue delete undo restores previous status", async () => {
    const { app, db } = bootAll();
    const { id, releaseTitle } = seedDownload(db);

    const del: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/delete`, { method: "POST" }),
    );
    expect(del.status).toBe(303);
    expect(del.headers.get("location")).toBe("/queue");

    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("deleted");

    const token = undoTokenFromCookie(del.headers.get("set-cookie") ?? "");

    const withFlash = await app.handle(
      new Request("http://localhost/queue", {
        headers: { cookie: del.headers.get("set-cookie") ?? "" },
      }),
    );
    expect(withFlash.status).toBe(200);
    const withFlashHtml = await withFlash.text();
    expect(withFlashHtml).toContain("Recent queue changes");
    expect(withFlashHtml).toContain(releaseTitle);
    expect(withFlashHtml).toContain("removed");
    expect(withFlashHtml).toContain(`/undo/${token}`);

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("grabbed");
  });

  test("queue undo band shows action labels for pause/resume/retry", async () => {
    const { app, db } = bootAll();
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);

    const pause = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);

    const resume = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("downloading");

    downloads.updateDownload(id, { status: "failed" });
    const retry = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/retry`, { method: "POST" }),
    );
    expect(retry.status).toBe(303);

    const band = await app.handle(new Request("http://localhost/queue"));
    const bandHtml = await band.text();
    expect(bandHtml).toContain("Recent queue changes");
    expect(bandHtml).toContain("paused");
    expect(bandHtml).toContain("resumed");
    expect(bandHtml).toContain("retried");

    const listing = await app.handle(new Request("http://localhost/recently-deleted"));
    const listingHtml = await listing.text();
    expect(listingHtml).toContain("paused");
    expect(listingHtml).toContain("resumed");
    expect(listingHtml).toContain("retried");
  });

  test("queue pause undo resumes in the client and says so", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);

    const token = undoTokenFromCookie(pause.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(calls.resumed).toContain("hash-undo");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("success");
    expect(flash.message).toContain("resumed (was paused)");
  });

  test("queue resume undo pauses in the client and says so", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "paused" });

    const resume: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("downloading");

    const token = undoTokenFromCookie(resume.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(calls.paused).toContain("hash-undo");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("success");
    expect(flash.message).toContain("paused again");
  });

  test("queue pause undo with unreachable client marks locally without claiming resume", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({
      downloadsService: fakeDownloadsService(calls, true),
    });
    const { id } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);

    const token = undoTokenFromCookie(pause.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("grabbed");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.message).toContain("marked");
    expect(flash.message).toContain("may still be paused");
    expect(flash.message).not.toContain("resumed (was paused)");
  });

  test("queue resume undo with unreachable client marks locally without claiming pause", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({
      downloadsService: fakeDownloadsService(calls, true),
    });
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "paused" });

    const resume: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);

    const token = undoTokenFromCookie(resume.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("paused");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.message).toContain("may still be downloading");
    expect(flash.message).not.toContain("paused again");
  });

  test("queue pause with confirmed client keeps the paused flash", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);
    expect(calls.paused).toContain("hash-undo");
    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("paused");
    const flash = flashMessageFromCookie(pause.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("info");
    expect(flash.message).toBe("Download paused.");
    expect(undoTokenFromCookie(pause.headers.get("set-cookie") ?? "")).toBeTruthy();
  });

  test("queue pause with unreachable client marks locally with honest copy and undo still works", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({
      downloadsService: fakeDownloadsService(calls, true),
    });
    const { id, releaseTitle } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);
    expect(calls.paused).toHaveLength(0);
    const downloads = createDownloadRepository(db);
    expect(downloads.findDownload(id)?.status).toBe("paused");
    const flash = flashMessageFromCookie(pause.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("info");
    expect(flash.message).toContain(releaseTitle);
    expect(flash.message).toContain("marked paused in Cevarr");
    expect(flash.message).toContain("may still be downloading");
    expect(flash.message).not.toBe("Download paused.");
    expect(flash.message).not.toContain("Download paused.");

    const token = undoTokenFromCookie(pause.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("grabbed");
    const undoFlash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(undoFlash.message).toContain("may still be paused");
  });

  test("queue resume with confirmed client keeps the resumed flash", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "paused" });

    const resume: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);
    expect(calls.resumed).toContain("hash-undo");
    expect(downloads.findDownload(id)?.status).toBe("downloading");
    const flash = flashMessageFromCookie(resume.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("success");
    expect(flash.message).toBe("Download resumed.");
    expect(undoTokenFromCookie(resume.headers.get("set-cookie") ?? "")).toBeTruthy();
  });

  test("queue resume with unreachable client marks locally with honest copy and undo still works", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({
      downloadsService: fakeDownloadsService(calls, true),
    });
    const { id, releaseTitle } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "paused" });

    const resume: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/resume`, { method: "POST" }),
    );
    expect(resume.status).toBe(303);
    expect(calls.resumed).toHaveLength(0);
    expect(downloads.findDownload(id)?.status).toBe("downloading");
    const flash = flashMessageFromCookie(resume.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("info");
    expect(flash.message).toContain(releaseTitle);
    expect(flash.message).toContain("marked downloading in Cevarr");
    expect(flash.message).toContain("may still be paused");
    expect(flash.message).not.toBe("Download resumed.");
    expect(flash.message).not.toContain("Download resumed.");

    const token = undoTokenFromCookie(resume.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("paused");
    const undoFlash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(undoFlash.message).toContain("may still be downloading");
  });

  test("queue pause undo without a downloads service marks locally with honest copy", async () => {
    const { app, db } = bootAll({ omitDownloadsServiceFromShell: true });
    const { id } = seedDownload(db);

    const pause: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }),
    );
    expect(pause.status).toBe(303);

    const token = undoTokenFromCookie(pause.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.message).toContain("may still be paused");
    expect(flash.message).not.toContain("resumed (was paused)");
  });

  test("queue retry undo restores previous status without a client call", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "failed" });

    const retry: Response = await app.handle(
      new Request(`http://localhost/queue/${String(id)}/retry`, { method: "POST" }),
    );
    expect(retry.status).toBe(303);

    const token = undoTokenFromCookie(retry.headers.get("set-cookie") ?? "");
    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("failed");
    expect(calls.paused).toHaveLength(0);
    expect(calls.resumed).toHaveLength(0);
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.message).toContain("returned to failed");
  });

  test("queue retried-undo flashes info when a replacement exists", async () => {
    const { app, db } = bootAll();
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, {
      status: "deleted",
      error: `Replaced by The Replacement Release`,
    });

    const token = registerSnapshot({
      kind: "download",
      downloadId: id,
      releaseTitle: "Old Release",
      previousStatus: "failed",
      action: "retried",
    });

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    const restored = downloads.findDownload(id);
    expect(restored?.status).toBe("failed");
    expect(restored?.error).toBe("");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("info");
    expect(flash.message).toContain("restored to failed in Cevarr");
    expect(flash.message).toContain("The Replacement Release");
    expect(flash.message).toContain("was not removed");
    expect(flash.message).toContain("download client");
  });

  test("queue retried-undo without replacement keeps success copy", async () => {
    const calls: FakeAdapterCalls = { resumed: [], paused: [] };
    const { app, db } = bootAll({ downloadsService: fakeDownloadsService(calls) });
    const { id } = seedDownload(db);
    const downloads = createDownloadRepository(db);
    downloads.updateDownload(id, { status: "failed", error: "" });

    const token = registerSnapshot({
      kind: "download",
      downloadId: id,
      releaseTitle: "Old Release",
      previousStatus: "failed",
      action: "retried",
    });

    const undo: Response = await app.handle(
      new Request(`http://localhost/undo/${token}`, { method: "POST" }),
    );
    expect(undo.status).toBe(303);
    expect(downloads.findDownload(id)?.status).toBe("failed");
    const flash = flashMessageFromCookie(undo.headers.get("set-cookie") ?? "");
    expect(flash.type).toBe("success");
    expect(flash.message).toContain("returned to failed");
  });

  test("undo window surfaces caveat the restart", async () => {
    const { app, db } = bootAll();
    seedDownload(db);

    const queue = await app.handle(new Request("http://localhost/queue"));
    expect(queue.status).toBe(200);
    const queueHtml = await queue.text();
    // The band only renders with a snapshot; register one so the caveat shows.
    registerSnapshot({
      kind: "download",
      downloadId: 1,
      releaseTitle: "Undo Window Release",
      previousStatus: "grabbed",
      action: "removed",
    });
    const queue2 = await app.handle(new Request("http://localhost/queue"));
    const queue2Html = await queue2.text();
    expect(queue2Html).toContain("until restart");
    expect(queueHtml).not.toContain("Undo available for 15 minutes</span>");

    const listing = await app.handle(new Request("http://localhost/recently-deleted"));
    const listingHtml = await listing.text();
    expect(listingHtml).toContain("until restart");
    expect(listingHtml).toContain("last 15 minutes");
  });

  test("recently deleted is undo history, not deletions only", async () => {
    const { app, db } = bootAll();
    const { id } = seedDownload(db);

    await app.handle(new Request(`http://localhost/queue/${String(id)}/pause`, { method: "POST" }));

    const response = await app.handle(new Request("http://localhost/recently-deleted"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Undo history");
    expect(html).toContain("Changes made in the last 15 minutes can be undone here");
    expect(html).toContain("until restart");
    expect(html).not.toContain("Items deleted within the last 15 minutes");
    expect(html).not.toContain("<th>Deleted</th>");
    expect(html).toContain("<th>Changed</th>");
    expect(html).toContain("download · paused");
    expect(html).toContain("Undo");
  });
});
