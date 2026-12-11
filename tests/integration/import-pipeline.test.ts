import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import {
  createImportPipeline,
  createDownloadRepository,
  createDownloadService,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  APP_SETTINGS,
} from "../../src/core";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function makeItem(
  db: Database,
  input: {
    readonly module: string;
    readonly title: string;
    readonly providerId: string;
    readonly libraryDir: string;
  },
): { id: number } {
  const library = createLibraryRepository(db);
  const rootFolder = library.addRootFolder(input.module, input.libraryDir);
  const item = library.upsertItem({
    module: input.module,
    type: input.module === "movies" ? "movie" : "series",
    title: input.title,
    sortTitle: input.title,
    year: input.module === "movies" ? 1999 : null,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: input.providerId,
    monitor: true,
    rootFolderId: rootFolder.id,
    folderPath: "",
    status: "wanted",
  });
  return { id: item.id };
}

function makeDownload(
  db: Database,
  input: {
    readonly itemId: number;
    readonly status: string;
    readonly releaseTitle: string;
  },
): number {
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
    itemId: input.itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: input.releaseTitle,
    clientId: `hash-${input.releaseTitle}`,
    category: "cevarr",
    status: input.status,
    size: 0,
  });
  return download.id;
}

function bootPipeline(db: Database): ReturnType<typeof createImportPipeline> {
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "" },
    { key: "imports.mode", default: "hardlink" },
    { key: "imports.template", default: "" },
  ]);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  return createImportPipeline({ db, downloads, library, settings });
}

interface CountRow {
  readonly count: number;
}

function countRows(db: Database, sql: string): number {
  const row = db.prepare<CountRow, []>(sql).get();
  return row?.count ?? 0;
}

describe("import pipeline integration", () => {
  test("movie imports as hardlink with matching inode", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-movie-"));
    const database = createTestDatabase("cevarr-import-movie-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "movies",
      title: "The Matrix",
      providerId: "603",
      libraryDir: path.join(directory, "library", "movies"),
    });
    const downloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "The Matrix",
    });

    const sourceDir = path.join(directory, "The Matrix (1999)");
    rmSync(sourceDir, { recursive: true, force: true });
    const sourceFile = path.join(sourceDir, "The.Matrix.1999.1080p.mkv");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(sourceFile, "movie-content");

    const pipeline = bootPipeline(database.db);
    const result = pipeline.importDownload(downloadId, { sourcePath: sourceDir });

    expect(result.module).toBe("movies");
    expect(result.mode).toBe("hardlink");
    expect(result.files.length).toBe(1);

    const sourceStat = statSync(sourceFile);
    const [destFile] = result.files;
    if (destFile === undefined) {
      throw new Error("expected at least one imported file");
    }
    const destStat = statSync(destFile.path);
    expect(destStat.ino).toBe(sourceStat.ino);
    expect(destStat.dev).toBe(sourceStat.dev);
  });

  test("sample file is ignored and import throws", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-sample-"));
    const database = createTestDatabase("cevarr-import-sample-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "movies",
      title: "The Matrix",
      providerId: "603",
      libraryDir: path.join(directory, "library", "movies"),
    });
    const downloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "The Matrix",
    });

    const sourceDir = path.join(directory, "The Matrix (1999)");
    rmSync(sourceDir, { recursive: true, force: true });
    const sourceFile = path.join(sourceDir, "The.Matrix.1999.Sample.1080p.mkv");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(sourceFile, "sample");

    const pipeline = bootPipeline(database.db);
    expect(() => pipeline.importDownload(downloadId, { sourcePath: sourceDir })).toThrow(
      /No importable video files/u,
    );
  });

  test("idempotent re-run does not duplicate media file rows", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-idempotent-"));
    const database = createTestDatabase("cevarr-import-idempotent-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "movies",
      title: "The Matrix",
      providerId: "603",
      libraryDir: path.join(directory, "library", "movies"),
    });
    const downloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "The Matrix",
    });

    const sourceDir = path.join(directory, "The Matrix (1999)");
    rmSync(sourceDir, { recursive: true, force: true });
    const sourceFile = path.join(sourceDir, "The.Matrix.1999.1080p.mkv");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(sourceFile, "movie-content");

    const pipeline = bootPipeline(database.db);
    pipeline.importDownload(downloadId, { sourcePath: sourceDir });

    expect(countRows(database.db, "SELECT COUNT(*) AS count FROM media_files")).toBe(1);

    // Re-run on same download should fail since download is now imported.
    expect(() => pipeline.importDownload(downloadId, { sourcePath: sourceDir })).toThrow(
      /already imported/u,
    );

    expect(countRows(database.db, "SELECT COUNT(*) AS count FROM media_files")).toBe(1);
  });

  test("poll auto-import removes the torrent and its source files", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-cleanup-"));
    const database = createTestDatabase("cevarr-import-cleanup-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const library = createLibraryRepository(database.db);
    const rootFolder = library.addRootFolder("movies", path.join(directory, "library"));
    const item = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "The Matrix",
      year: 1999,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "603",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
      status: "downloading",
    });

    const sourceRoot = path.join(directory, "downloads");
    const sourceDir = path.join(sourceRoot, "The.Matrix.1999.1080p.BluRay.x264-GROUP");
    mkdirSync(sourceDir, { recursive: true });
    const sourceFile = path.join(sourceDir, "The.Matrix.1999.1080p.mkv");
    writeFileSync(sourceFile, "movie-content");

    const deleted: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/api/v2/auth/login") {
          return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
        }
        if (url.pathname === "/api/v2/torrents/info") {
          return new Response(
            JSON.stringify([
              {
                hash: "cleanuphash",
                name: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
                state: "stalledUP",
                progress: 1,
                size: 12,
                save_path: "/downloads",
                category: "movies",
              },
            ]),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname === "/api/v2/torrents/delete") {
          deleted.push(await request.text());
          return new Response("", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const downloads = createDownloadRepository(database.db);
      const client = downloads.createDownloadClient({
        name: "qBittorrent",
        type: "qbittorrent",
        baseUrl: `http://localhost:${String(server.port)}`,
        username: "admin",
        password: "secret",
        categoryMap: [],
        pathMapping: [{ remote: "/downloads", local: sourceRoot }],
        enabled: true,
      });
      const download = downloads.createDownload({
        itemId: item.id,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        releaseTitle: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
        clientId: "cleanuphash",
        category: "movies",
        status: "downloading",
        size: 0,
      });

      const settings = createSettingsService(database.db, APP_SETTINGS);
      const pipeline = createImportPipeline({ db: database.db, downloads, library, settings });
      const service = createDownloadService({
        db: database.db,
        downloads,
        library,
        releases: createReleasesRepository(database.db),
        settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
        importPipeline: pipeline,
      });

      await service.poll();

      expect(downloads.findDownload(download.id)?.status).toBe("imported");
      const files = database.db.query<{ path: string }, []>("SELECT path FROM media_files").all();
      expect(files.length).toBe(1);
      expect(existsSync(files[0]?.path ?? "")).toBe(true);
      // Torrent source is gone, its empty folder pruned, torrent removed.
      expect(existsSync(sourceFile)).toBe(false);
      expect(existsSync(sourceDir)).toBe(false);
      expect(deleted.length).toBe(1);
      expect(deleted[0]).toContain("cleanuphash");
      expect(deleted[0]).toContain("delete_files=false");
    } finally {
      await server.stop();
    }
  });

  test("download polling auto-imports a completed torrent", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-auto-"));
    const database = createTestDatabase("cevarr-import-auto-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const library = createLibraryRepository(database.db);
    const rootFolder = library.addRootFolder("movies", path.join(directory, "library"));
    const item = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "The Matrix",
      year: 1999,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "603",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
      status: "downloading",
    });

    const sourceRoot = path.join(directory, "downloads");
    const sourceDir = path.join(sourceRoot, "The Matrix (1999)");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "The.Matrix.1999.1080p.mkv"), "movie-content");

    const server = Bun.serve({
      port: 0,
      fetch(request): Response {
        const url = new URL(request.url);
        if (url.pathname === "/api/v2/auth/login") {
          return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
        }
        if (url.pathname === "/api/v2/torrents/info") {
          return new Response(
            JSON.stringify([
              {
                hash: "autoimporthash",
                name: "The Matrix (1999)",
                state: "stalledUP",
                progress: 1,
                size: 12,
                save_path: "/downloads",
                category: "movies",
              },
            ]),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const downloads = createDownloadRepository(database.db);
      const client = downloads.createDownloadClient({
        name: "qBittorrent",
        type: "qbittorrent",
        baseUrl: `http://localhost:${String(server.port)}`,
        username: "admin",
        password: "secret",
        categoryMap: [],
        pathMapping: [{ remote: "/downloads", local: sourceRoot }],
        enabled: true,
      });
      const download = downloads.createDownload({
        itemId: item.id,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        releaseTitle: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
        clientId: "autoimporthash",
        category: "movies",
        status: "downloading",
        size: 0,
      });

      const settings = createSettingsService(database.db, APP_SETTINGS);
      const pipeline = createImportPipeline({ db: database.db, downloads, library, settings });
      const service = createDownloadService({
        db: database.db,
        downloads,
        library,
        releases: createReleasesRepository(database.db),
        settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
        importPipeline: pipeline,
      });

      await service.poll();

      expect(downloads.findDownload(download.id)?.status).toBe("imported");
      expect(library.findItemById(item.id)?.status).toBe("available");
      const files = database.db.query<{ path: string }, []>("SELECT path FROM media_files").all();
      expect(files.length).toBe(1);
      expect(existsSync(files[0]?.path ?? "")).toBe(true);
    } finally {
      await server.stop();
    }
  });
});
