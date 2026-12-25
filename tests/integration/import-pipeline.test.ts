import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  createWanted,
} from "../../src/core";
import type { ImportFs } from "../../src/core";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

/** A scratch folder that is removed after the test. */
function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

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

async function pollCompletedTorrent(removeTorrentSetting?: string): Promise<{
  readonly status: string | undefined;
  readonly files: { path: string }[];
  readonly sourceFile: string;
  readonly sourceDir: string;
  readonly deleted: readonly string[];
}> {
  const directory = temporaryDirectory("cevarr-import-cleanup-");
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
    if (removeTorrentSetting !== undefined) {
      settings.set("imports.removeTorrentAfterImport", removeTorrentSetting);
    }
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

    return {
      status: downloads.findDownload(download.id)?.status,
      files: database.db.query<{ path: string }, []>("SELECT path FROM media_files").all(),
      sourceFile,
      sourceDir,
      deleted,
    };
  } finally {
    await server.stop();
  }
}

describe("import pipeline integration", () => {
  test("movie imports as hardlink with matching inode", async () => {
    const directory = temporaryDirectory("cevarr-import-movie-");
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
    const result = await pipeline.importDownload(downloadId, { sourcePath: sourceDir });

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

  test("sample file is ignored and import throws", async () => {
    const directory = temporaryDirectory("cevarr-import-sample-");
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
    await expect(pipeline.importDownload(downloadId, { sourcePath: sourceDir })).rejects.toThrow(
      /No importable video files/u,
    );
  });

  test("idempotent re-run does not duplicate media file rows", async () => {
    const directory = temporaryDirectory("cevarr-import-idempotent-");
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
    await pipeline.importDownload(downloadId, { sourcePath: sourceDir });

    expect(countRows(database.db, "SELECT COUNT(*) AS count FROM media_files")).toBe(1);

    // Re-run on same download should fail since download is now imported.
    await expect(pipeline.importDownload(downloadId, { sourcePath: sourceDir })).rejects.toThrow(
      /already imported/u,
    );

    expect(countRows(database.db, "SELECT COUNT(*) AS count FROM media_files")).toBe(1);
  });

  test("tv pack file translates TVDB numbers to the mapped TMDB episode", async () => {
    const directory = temporaryDirectory("cevarr-import-tvdb-");
    const database = createTestDatabase("cevarr-import-tvdb-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "tv",
      title: "Game of Thrones",
      providerId: "1399",
      libraryDir: path.join(directory, "library", "tv"),
    });
    const library = createLibraryRepository(database.db);
    library.upsertSeries(itemId, {
      itemId,
      network: "",
      firstAirDate: "2011-04-17",
      status: "",
      tvdbId: 81_189,
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              title: "Winter Is Coming",
              airDate: "2011-04-17",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 1,
              tvdbEpisodeId: 201,
            },
            {
              episodeNumber: 2,
              title: "The Kingsroad",
              airDate: "2011-04-24",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 3,
              tvdbEpisodeId: 203,
            },
          ],
        },
      ],
    });
    const kingsroad = library
      .findEpisodesBySeries(itemId)
      .find((episode) => episode.title === "The Kingsroad");
    expect(kingsroad).toBeDefined();

    const downloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "Game.of.Thrones.S01E03.1080p.WEB-DL",
    });

    const sourceDir = path.join(directory, "Game.of.Thrones.S01E03");
    rmSync(sourceDir, { recursive: true, force: true });
    const sourceFile = path.join(sourceDir, "Game.of.Thrones.S01E03.1080p.WEB-DL.mkv");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(sourceFile, "episode-content");

    const pipeline = bootPipeline(database.db);
    const result = await pipeline.importDownload(downloadId, { sourcePath: sourceDir });

    // TVDB S01E03 is TMDB S01E02 ("The Kingsroad") — named with TMDB numbers.
    expect(result.files.length).toBe(1);
    const [destFile] = result.files;
    if (destFile === undefined) {
      throw new Error("expected at least one imported file");
    }
    expect(destFile.relativePath).toContain("S01E02");
    expect(destFile.relativePath).toContain("The Kingsroad");
    if (kingsroad === undefined) {
      throw new Error("expected kingsroad episode");
    }
    expect(destFile.episodeIds).toEqual([kingsroad.id]);

    // episode_files links the media file once to the mapped episode only.
    // (ImportedFile.mediaFileId is a placeholder 0 in the result; the stored
    // row carries source_download_id, so join from there.)
    const links = database.db
      .query<{ episode_id: number }, [number]>(
        `SELECT ef.episode_id FROM episode_files ef
         JOIN media_files mf ON mf.id = ef.media_file_id
         WHERE mf.source_download_id = ?`,
      )
      .all(downloadId);
    expect(links.map((link) => link.episode_id)).toEqual([kingsroad.id]);
  });

  test("single-episode download names the file with the downloaded episode", async () => {
    const directory = temporaryDirectory("cevarr-import-tvep-");
    const database = createTestDatabase("cevarr-import-tvep-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "tv",
      title: "Game of Thrones",
      providerId: "1399",
      libraryDir: path.join(directory, "library", "tv"),
    });
    const library = createLibraryRepository(database.db);
    library.upsertSeries(itemId, {
      itemId,
      network: "",
      firstAirDate: "2011-04-17",
      status: "",
      tvdbId: 81_189,
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 2,
              title: "The Kingsroad",
              airDate: "2011-04-24",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 3,
              tvdbEpisodeId: 203,
            },
          ],
        },
      ],
    });
    const kingsroad = library
      .findEpisodesBySeries(itemId)
      .find((episode) => episode.title === "The Kingsroad");
    expect(kingsroad).toBeDefined();
    if (kingsroad === undefined) {
      throw new Error("expected kingsroad episode");
    }

    const downloads = createDownloadRepository(database.db);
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
    downloads.createDownload({
      itemId,
      episodeId: kingsroad.id,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Game.of.Thrones.S01E03.1080p.WEB-DL",
      clientId: "hash-single",
      category: "cevarr",
      status: "completed",
      size: 0,
    });
    const downloadId = downloads.findDownloadByClientId("hash-single")?.id;
    if (downloadId === undefined) {
      throw new Error("expected single-episode download");
    }

    const sourceDir = path.join(directory, "single");
    rmSync(sourceDir, { recursive: true, force: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(
      path.join(sourceDir, "Game.of.Thrones.S01E03.1080p.WEB-DL.mkv"),
      "episode-content",
    );

    const pipeline = bootPipeline(database.db);
    const result = await pipeline.importDownload(downloadId, { sourcePath: sourceDir });

    // The file is named with the downloaded episode's TMDB numbers, not S00E00.
    expect(result.files.length).toBe(1);
    const [destFile] = result.files;
    if (destFile === undefined) {
      throw new Error("expected at least one imported file");
    }
    expect(destFile.relativePath).toContain("Season 1");
    expect(destFile.relativePath).toContain("S01E02");
    expect(destFile.relativePath).toContain("The Kingsroad");
    expect(destFile.episodeIds).toEqual([kingsroad.id]);
  });

  test("poll auto-import removes the torrent and its source files", async () => {
    const result = await pollCompletedTorrent("true");

    expect(result.status).toBe("imported");
    expect(result.files.length).toBe(1);
    expect(existsSync(result.files[0]?.path ?? "")).toBe(true);
    // Torrent source is gone, its empty folder pruned, torrent removed.
    expect(existsSync(result.sourceFile)).toBe(false);
    expect(existsSync(result.sourceDir)).toBe(false);
    expect(result.deleted.length).toBe(1);
    expect(result.deleted[0]).toContain("cleanuphash");
    expect(result.deleted[0]).toContain("deleteFiles=false");
  });

  test("poll auto-import keeps the torrent and its source files by default", async () => {
    const result = await pollCompletedTorrent();

    expect(result.status).toBe("imported");
    expect(result.files.length).toBe(1);
    expect(existsSync(result.files[0]?.path ?? "")).toBe(true);
    expect(existsSync(result.sourceFile)).toBe(true);
    expect(result.deleted).toEqual([]);
  });

  test("download polling auto-imports a completed torrent", async () => {
    const directory = temporaryDirectory("cevarr-import-auto-");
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
      expect(createWanted({ db: database.db, settings }).statuses([item.id]).get(item.id)).toBe(
        "available",
      );
      const files = database.db.query<{ path: string }, []>("SELECT path FROM media_files").all();
      expect(files.length).toBe(1);
      expect(existsSync(files[0]?.path ?? "")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("hardlink falls back to copy when source and destination are on different filesystems", async () => {
    const directory = temporaryDirectory("cevarr-import-copy-");
    const database = createTestDatabase("cevarr-import-copy-");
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

    const libraryRoot = path.join(directory, "library", "movies");
    mkdirSync(libraryRoot, { recursive: true });

    // Fake filesystem: source and destination report different `dev` numbers,
    // so hardlink is impossible and the executor falls back to copy.
    const devMap = new Map<string, number>([
      [directory, 1],
      [libraryRoot, 2],
    ]);

    const fs: ImportFs = {
      stat: (p: string) => {
        const dir = p.slice(0, p.lastIndexOf("/")) || "/";
        const dev = devMap.get(dir) ?? 0;
        return { size: 0, isDirectory: () => false, dev };
      },
      copyFile: async (sourcePath: string, destinationPath: string): Promise<void> => {
        copyFileSync(sourcePath, destinationPath);
      },
      link: () => {
        throw new Error("EXDEV: cross-device link not permitted");
      },
      rename: (oldPath: string, newPath: string): void => {
        renameSync(oldPath, newPath);
      },
      unlink: (p: string): void => {
        unlinkSync(p);
      },
      rm: (
        p: string,
        options?: { readonly recursive?: boolean; readonly force?: boolean },
      ): void => {
        rmSync(p, options);
      },
      mkdir: (p: string, options?: { readonly recursive?: boolean }): void => {
        mkdirSync(p, options as unknown as { recursive?: boolean });
      },
    };

    const settings = createSettingsService(database.db, [
      { key: "app.name", default: "Cevarr" },
      { key: "general.timezone", default: "UTC" },
      { key: "metadata.tmdbApiKey", default: "" },
      { key: "imports.mode", default: "hardlink" },
      { key: "imports.template", default: "" },
    ]);
    const downloads = createDownloadRepository(database.db);
    const pipeline = createImportPipeline({
      db: database.db,
      downloads,
      library: createLibraryRepository(database.db),
      settings,
      fs,
    });

    const result = await pipeline.importDownload(downloadId, { sourcePath: sourceDir });
    expect(result.mode).toBe("copy");

    const [destFile] = result.files;
    if (destFile === undefined) {
      throw new Error("expected at least one imported file");
    }
    const destStat = statSync(destFile.path);
    expect(destStat.dev).not.toBe(devMap.get(directory));
    expect(existsSync(destFile.path)).toBe(true);
  });

  test("upgrade imports new file, deletes old file, and records upgrade event", async () => {
    const directory = temporaryDirectory("cevarr-import-upgrade-");
    const database = createTestDatabase("cevarr-import-upgrade-");
    databases.push(database.db);
    runMigrations(database.db, loadCoreMigrations());

    const { id: itemId } = makeItem(database.db, {
      module: "movies",
      title: "The Matrix",
      providerId: "603",
      libraryDir: path.join(directory, "library", "movies"),
    });

    const sourceDir = path.join(directory, "source");
    rmSync(sourceDir, { recursive: true, force: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "The.Matrix.1999.720p.WEB-DL.mkv"), "old-content");

    const pipeline = bootPipeline(database.db);
    const oldDownloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "The Matrix (1999) 720p WEB-DL",
    });
    const oldResult = await pipeline.importDownload(oldDownloadId, { sourcePath: sourceDir });
    expect(oldResult.mode).toBe("hardlink");

    const oldFiles = database.db.query<{ path: string }, []>("SELECT path FROM media_files").all();
    expect(oldFiles.length).toBe(1);

    // New download with a better release.
    writeFileSync(path.join(sourceDir, "The.Matrix.1999.1080p.BluRay.mkv"), "new-content");
    const newDownloadId = makeDownload(database.db, {
      itemId,
      status: "completed",
      releaseTitle: "The Matrix (1999) 1080p BluRay",
    });
    const newResult = await pipeline.importDownload(newDownloadId, { sourcePath: sourceDir });
    expect(newResult.mode).toBe("hardlink");

    // Old library file deleted after new import succeeds.
    expect(existsSync(oldFiles[0]?.path ?? "")).toBe(false);

    const files = database.db.query<{ path: string }, []>("SELECT path FROM media_files").all();
    expect(files.length).toBe(1);

    const history = database.db
      .query<{ event_type: string }, []>("SELECT event_type FROM history ORDER BY id")
      .all();
    expect(history.map((row) => row.event_type)).toContain("upgrade");
  });
});
