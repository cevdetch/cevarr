import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClientItem, DownloadClient } from "../../src/core/downloads/client";
import { createQbittorrentAdapter } from "../../src/core/downloads/qbittorrent";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { ENGLISH, finishedJobs } from "../../src/core/downloads/sabnzbd-jobs";
import type { DownloadClientRow } from "../../src/core/downloads/types";
import { listUnusedDownloads, MIN_UNUSED_AGE_MS } from "../../src/core/downloads/unused-downloads";
import { createPathOverlapIndex } from "../../src/core/downloads/unused-paths";
import { createLibraryRepository } from "../../src/core/library/repository";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => void)[] = [];
const NOW_MS = Date.parse("2027-01-10T12:00:00.000Z");
const OLD_MS = NOW_MS - MIN_UNUSED_AGE_MS - 60_000;

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

interface Harness {
  readonly db: ReturnType<typeof createTestDatabase>["db"];
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly root: string;
  readonly libraryDir: string;
  readonly downloadDir: string;
  readonly addClient: (
    overrides?: Partial<Parameters<ReturnType<typeof createDownloadRepository>["createDownloadClient"]>[0]>,
  ) => DownloadClientRow;
  readonly addMovieFile: (options: {
    readonly title: string;
    readonly filePath: string;
    readonly sourceDownloadId?: number | null;
  }) => number;
  readonly addSeriesFile: (options: {
    readonly title: string;
    readonly filePath: string;
    readonly sourceDownloadId?: number | null;
  }) => number;
}

function makeHarness(): Harness {
  const database = createTestDatabase("cevarr-unused-unit-");
  runMigrations(database.db, loadCoreMigrations());
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-fs-"));
  const libraryDir = path.join(root, "library");
  const downloadDir = path.join(root, "downloads");
  mkdirSync(path.join(libraryDir, "movies"), { recursive: true });
  mkdirSync(path.join(libraryDir, "tv"), { recursive: true });
  mkdirSync(path.join(downloadDir, "movies"), { recursive: true });
  mkdirSync(path.join(downloadDir, "tv"), { recursive: true });
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  const library = createLibraryRepository(database.db);
  const downloads = createDownloadRepository(database.db);
  library.addRootFolder("movies", path.join(libraryDir, "movies"));
  library.addRootFolder("tv", path.join(libraryDir, "tv"));

  let seq = 0;
  function insertItem(input: {
    readonly module: "movies" | "tv";
    readonly title: string;
    readonly filePath: string;
    readonly sourceDownloadId: number | null;
  }): number {
    seq += 1;
    const itemId = Number(
      database.db
        .query(
          `INSERT INTO items (module, type, title, sort_title, year, overview, provider, provider_id, folder_path, status, monitor, created_at, updated_at)
           VALUES (?, ?, ?, ?, 2024, '', 'tmdb', ?, ?, 'available', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(
          input.module,
          input.module === "movies" ? "movie" : "series",
          input.title,
          input.title.toLowerCase(),
          `p-${String(seq)}`,
          path.dirname(input.filePath),
        ).lastInsertRowid,
    );
    database.db
      .query(
        `INSERT INTO media_files (item_id, path, relative_path, size, quality, source_download_id, imported_at)
         VALUES (?, ?, ?, 1024, '1080p', ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(itemId, input.filePath, path.basename(input.filePath), input.sourceDownloadId);
    return itemId;
  }

  return {
    db: database.db,
    library,
    downloads,
    root,
    libraryDir,
    downloadDir,
    addClient(overrides = {}): DownloadClientRow {
      return downloads.createDownloadClient({
        name: "qBit",
        type: "qbittorrent",
        baseUrl: "http://localhost:8080",
        username: "admin",
        password: "secret",
        categoryMap: [
          { module: "movies", category: "movies" },
          { module: "tv", category: "tv" },
        ],
        pathMapping: [{ remote: "/remote", local: downloadDir }],
        enabled: true,
        ...overrides,
      });
    },
    addMovieFile({ title, filePath, sourceDownloadId = null }): number {
      return insertItem({ module: "movies", title, filePath, sourceDownloadId });
    },
    addSeriesFile({ title, filePath, sourceDownloadId = null }): number {
      return insertItem({ module: "tv", title, filePath, sourceDownloadId });
    },
  };
}

function writeSizedFile(filePath: string, bytes: number, mtimeMs = OLD_MS): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
  const mtime = new Date(mtimeMs);
  utimesSync(filePath, mtime, mtime);
}

function setDirOld(dirPath: string, mtimeMs = OLD_MS): void {
  const mtime = new Date(mtimeMs);
  utimesSync(dirPath, mtime, mtime);
}

function makeItem(overrides: Partial<ClientItem>): ClientItem {
  return {
    id: "hash-1",
    name: "Release",
    state: "completed",
    error: "",
    progress: 1,
    numSeeders: 1,
    numPeers: 0,
    savePath: "/remote/movies",
    contentPath: "/remote/movies/Release",
    category: "movies",
    finishedSeeding: false,
    completedAt: OLD_MS,
    ratio: 1.5,
    ...overrides,
  };
}

function stubAdapter(items: readonly ClientItem[], fail?: Error): DownloadClient {
  return {
    async login(): Promise<void> {
      if (fail !== undefined) {
        throw fail;
      }
    },
    async add(): Promise<string> {
      return "";
    },
    async list(): Promise<readonly ClientItem[]> {
      return items;
    },
    async pause(): Promise<void> {
      /* noop */
    },
    async resume(): Promise<void> {
      /* noop */
    },
    async remove(): Promise<void> {
      /* noop */
    },
    async ensureCategory(): Promise<void> {
      /* noop */
    },
    async capture(): Promise<null> {
      return null;
    },
    async restore(): Promise<void> {
      /* noop */
    },
  };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

describe("client metadata parsing for unused downloads", () => {
  test("qBittorrent parses completion_on, ratio and drops sentinel timestamps", async () => {
    const adapter = createQbittorrentAdapter({
      baseUrl: "http://qbit.local",
      username: "admin",
      password: "secret",
      fetch: (async (input: string | URL | Request): Promise<Response> => {
        const url = requestUrl(input);
        if (url.endsWith("/api/v2/auth/login")) {
          return new Response("Ok.", { headers: { "set-cookie": "SID=abc; Path=/" } });
        }
        return Response.json([
          {
            hash: "aaa",
            name: "Done",
            state: "uploading",
            progress: 1,
            size: 1234,
            completion_on: 1_700_000_000,
            ratio: 2.35,
            save_path: "/downloads/movies",
            content_path: "/downloads/movies/Done",
            category: "movies",
          },
          {
            hash: "bbb",
            name: "FallbackSize",
            state: "uploading",
            progress: 1,
            total_size: 5678,
            completion_on: 4_294_967_295,
            ratio: -1,
            save_path: "/downloads/movies",
            content_path: "/downloads/movies/FallbackSize",
            category: "movies",
          },
          {
            hash: "ccc",
            name: "ZeroCompletion",
            state: "downloading",
            progress: 0.5,
            completion_on: 0,
            ratio: Number.NaN,
          },
        ]);
      }) as typeof fetch,
    });

    const items = await adapter.list();
    expect(items[0]?.completedAt).toBe(1_700_000_000_000);
    expect(items[0]?.ratio).toBe(2.35);
    expect(items[1]?.completedAt).toBeUndefined();
    expect(items[1]?.ratio).toBeUndefined();
    expect(items[2]?.completedAt).toBeUndefined();
    expect(items[2]?.ratio).toBeUndefined();
  });

  test("SABnzbd parses completed timestamp on completed history jobs", () => {
    const items = finishedJobs(
      {
        slots: [
          {
            nzo_id: "nzo-1",
            name: "Movie.2024",
            category: "movies",
            status: "Completed",
            storage: "/downloads/movies/Movie.2024/Movie.2024.mkv",
            completed: 1_700_000_123,
          },
          {
            nzo_id: "nzo-2",
            name: "BadTimestamp",
            category: "movies",
            status: "Completed",
            storage: "/downloads/movies/BadTimestamp/BadTimestamp.mkv",
            completed: 0,
          },
        ],
      },
      ENGLISH,
    );
    expect(items[0]?.completedAt).toBe(1_700_000_123_000);
    expect(items[0]?.ratio).toBeUndefined();
    expect(items[1]?.completedAt).toBeUndefined();
  });
});

describe("listUnusedDownloads classification and rules", () => {
  test("classifies hardlinks, in-place files, copies, unused, partly used and leftovers accurately", async () => {
    const h = makeHarness();
    const client = h.addClient();

    // 1. Hardlinked movie + extra .nfo + Sample/ -> MUST NOT be listed
    const hlDownload = path.join(h.downloadDir, "movies", "HardlinkedMovie", "movie.mkv");
    writeSizedFile(hlDownload, 5000);
    writeSizedFile(path.join(h.downloadDir, "movies", "HardlinkedMovie", "movie.nfo"), 100);
    writeSizedFile(path.join(h.downloadDir, "movies", "HardlinkedMovie", "Sample", "sample.mkv"), 400);
    const hlLibrary = path.join(h.libraryDir, "movies", "HardlinkedMovie", "movie.mkv");
    mkdirSync(path.dirname(hlLibrary), { recursive: true });
    linkSync(hlDownload, hlLibrary);
    h.addMovieFile({ title: "Hardlinked Movie", filePath: hlLibrary });

    // 2. Torrent used directly in place (library points at the download file itself) -> MUST NOT be listed
    const inPlaceFile = path.join(h.downloadDir, "movies", "InPlaceMovie", "inplace.mkv");
    writeSizedFile(inPlaceFile, 4000);
    h.addMovieFile({ title: "In Place Movie", filePath: inPlaceFile });

    // 3. Library copy imported by Cevarr (separate inode, live source_download_id) -> library_copy
    const copyDownload = path.join(h.downloadDir, "movies", "CopiedMovie", "copied.mkv");
    writeSizedFile(copyDownload, 3000);
    const copyLibrary = path.join(h.libraryDir, "movies", "CopiedMovie", "copied.mkv");
    writeSizedFile(copyLibrary, 3000);
    const importedRow = h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-copy",
      releaseTitle: "CopiedMovie",
      category: "movies",
      status: "imported",
      size: 3000,
    });
    h.addMovieFile({ title: "Copied Movie", filePath: copyLibrary, sourceDownloadId: importedRow.id });

    // 4. Unlinked / migrated torrent -> unused
    const unusedFile = path.join(h.downloadDir, "movies", "MigratedMovie", "old.mkv");
    writeSizedFile(unusedFile, 2500);

    // 5. Season pack with 1 hardlinked ep + 1 unused ep -> partly_used naming the staying title
    const packDir = path.join(h.downloadDir, "tv", "SeasonPack");
    const ep1Download = path.join(packDir, "S01E01.mkv");
    const ep2Download = path.join(packDir, "S01E02.mkv");
    writeSizedFile(ep1Download, 6000);
    writeSizedFile(ep2Download, 4000);
    const ep1Library = path.join(h.libraryDir, "tv", "Great Show", "S01E01.mkv");
    mkdirSync(path.dirname(ep1Library), { recursive: true });
    linkSync(ep1Download, ep1Library);
    h.addSeriesFile({ title: "Great Show", filePath: ep1Library });

    // 6. Leftover folder with no client item + dotfile that must be ignored
    const leftoverDir = path.join(h.downloadDir, "movies", "OrphanFolder");
    writeSizedFile(path.join(leftoverDir, "orphan.mkv"), 1500);
    setDirOld(leftoverDir);
    writeSizedFile(path.join(h.downloadDir, "movies", ".hidden-state"), 100);

    const items: readonly ClientItem[] = [
      makeItem({ id: "hash-hl", name: "HardlinkedMovie", contentPath: "/remote/movies/HardlinkedMovie" }),
      makeItem({ id: "hash-inplace", name: "InPlaceMovie", contentPath: "/remote/movies/InPlaceMovie" }),
      makeItem({ id: "hash-copy", name: "CopiedMovie", contentPath: "/remote/movies/CopiedMovie", ratio: 3.2 }),
      makeItem({ id: "hash-unused", name: "MigratedMovie", contentPath: "/remote/movies/MigratedMovie", ratio: 0.75 }),
      makeItem({
        id: "hash-pack",
        name: "SeasonPack",
        category: "tv",
        savePath: "/remote/tv",
        contentPath: "/remote/tv/SeasonPack",
        ratio: 1.1,
      }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies", "tv"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.absentLibraryFolders).toEqual([]);
    expect(report.unreachableClients).toEqual([]);
    expect(report.leftoversSkipped).toBe(false);
    expect(report.entries.map((entry) => [entry.name, entry.reason, entry.reclaimableSize, entry.size])).toEqual([
      ["SeasonPack", "partly_used", 4000, 10_000],
      ["CopiedMovie", "library_copy", 3000, 3000],
      ["MigratedMovie", "unused", 2500, 2500],
      ["OrphanFolder", "leftover", 1500, 1500],
    ]);
    expect(report.entries[0]?.usedTitles.map((t) => `${t.title}:${String(t.fileCount)}`)).toEqual(["Great Show:1"]);
    // totalSize counts only reclaimable bytes (4000 + 3000 + 2500 + 1500 = 11000), excluding the 6000 staying in library.
    expect(report.totalSize).toBe(11_000);
  });

  test("Rule 1 & 4: ignores other categories, active/queued/too-recent items, and protects cross-seeded paths", async () => {
    const h = makeHarness();
    const client = h.addClient();

    // Non-Cevarr category torrent and sibling folder
    writeSizedFile(path.join(h.downloadDir, "linux", "ubuntu.iso"), 5000);
    // Exact 24h boundary: 1ms too recent vs exact 24h old
    writeSizedFile(path.join(h.downloadDir, "movies", "TooRecent", "a.mkv"), 2000, NOW_MS - MIN_UNUSED_AGE_MS + 1);
    writeSizedFile(path.join(h.downloadDir, "movies", "ExactBoundary", "b.mkv"), 2100, NOW_MS - MIN_UNUSED_AGE_MS);
    // Queued (waiting for import)
    writeSizedFile(path.join(h.downloadDir, "movies", "WaitingImport", "c.mkv"), 2200);
    h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-waiting",
      releaseTitle: "WaitingImport",
      category: "movies",
      status: "completed",
      size: 2200,
    });
    // Cross-seeded: eligible torrent shares path with an active/other-category torrent
    writeSizedFile(path.join(h.downloadDir, "movies", "CrossProtected", "d.mkv"), 2300);
    // Two eligible cross-seeded torrents sharing same files -> totalSize deduplicated
    writeSizedFile(path.join(h.downloadDir, "movies", "CrossEligible", "e.mkv"), 3000);
    // Checking / moving / downloading states
    writeSizedFile(path.join(h.downloadDir, "movies", "StillBusy", "f.mkv"), 2400);

    const items: readonly ClientItem[] = [
      makeItem({
        id: "hash-other",
        name: "ubuntu.iso",
        category: "linux",
        savePath: "/remote/linux",
        contentPath: "/remote/linux/ubuntu.iso",
      }),
      makeItem({
        id: "hash-recent",
        name: "TooRecent",
        contentPath: "/remote/movies/TooRecent",
        completedAt: NOW_MS - MIN_UNUSED_AGE_MS + 1,
      }),
      makeItem({
        id: "hash-exact",
        name: "ExactBoundary",
        contentPath: "/remote/movies/ExactBoundary",
        completedAt: NOW_MS - MIN_UNUSED_AGE_MS,
      }),
      makeItem({ id: "hash-waiting", name: "WaitingImport", contentPath: "/remote/movies/WaitingImport" }),
      makeItem({ id: "hash-cross-1", name: "CrossProtected", contentPath: "/remote/movies/CrossProtected" }),
      makeItem({
        id: "hash-cross-other",
        name: "CrossProtectedOther",
        category: "other-tracker",
        contentPath: "/remote/movies/CrossProtected",
      }),
      makeItem({ id: "hash-dup-1", name: "CrossEligible-A", contentPath: "/remote/movies/CrossEligible" }),
      makeItem({ id: "hash-dup-2", name: "CrossEligible-B", contentPath: "/remote/movies/CrossEligible" }),
      makeItem({ id: "hash-busy", name: "StillBusy", state: "busy", contentPath: "/remote/movies/StillBusy" }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies", "tv"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => entry.name)).toEqual(["CrossEligible-A", "CrossEligible-B", "ExactBoundary"]);
    expect(report.totalSize).toBe(5100);
  });

  test("Rule 2 & 8: unreadable files or directories count as used, and symlinks are never followed", async () => {
    const h = makeHarness();
    h.addClient();

    // Unreadable file (chmod 0o000)
    const unreadFile = path.join(h.downloadDir, "movies", "UnreadFile", "secret.mkv");
    writeSizedFile(unreadFile, 2000);
    chmodSync(unreadFile, 0o000);
    cleanups.push(() => {
      chmodSync(unreadFile, 0o644);
    });

    // Unreadable subfolder (chmod 0o000)
    const unreadSub = path.join(h.downloadDir, "movies", "UnreadDir", "locked");
    writeSizedFile(path.join(unreadSub, "movie.mkv"), 2000);
    chmodSync(unreadSub, 0o000);
    cleanups.push(() => {
      chmodSync(unreadSub, 0o755);
    });

    // Outside file pointed to by symlinks
    const outsideDir = path.join(h.root, "outside");
    const outsideFile = path.join(outsideDir, "important.mkv");
    writeSizedFile(outsideFile, 99_999);

    // Root symlink torrent -> must count as uncertain/used and NOT be listed
    const rootLink = path.join(h.downloadDir, "movies", "RootSymlink");
    symlinkSync(outsideDir, rootLink);

    // Interior symlink to outside dir + self-referential symlink loop -> never followed, size excludes outsideFile
    const withInteriorLink = path.join(h.downloadDir, "movies", "HasInteriorSymlink");
    writeSizedFile(path.join(withInteriorLink, "real.mkv"), 1200);
    symlinkSync(outsideDir, path.join(withInteriorLink, "escape"));
    symlinkSync(withInteriorLink, path.join(withInteriorLink, "loop"));
    setDirOld(withInteriorLink);

    // Leftover root symlink -> ignored
    symlinkSync(outsideDir, path.join(h.downloadDir, "movies", "LeftoverSymlink"));

    const items: readonly ClientItem[] = [
      makeItem({ id: "hash-uf", name: "UnreadFile", contentPath: "/remote/movies/UnreadFile" }),
      makeItem({ id: "hash-ud", name: "UnreadDir", contentPath: "/remote/movies/UnreadDir" }),
      makeItem({ id: "hash-rl", name: "RootSymlink", contentPath: "/remote/movies/RootSymlink" }),
      makeItem({ id: "hash-il", name: "HasInteriorSymlink", contentPath: "/remote/movies/HasInteriorSymlink" }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => [entry.name, entry.size])).toEqual([["HasInteriorSymlink", 1200]]);
  });

  test("Rule 6: stops judging when a library folder looks absent or unmounted", async () => {
    const h = makeHarness();
    h.addClient();

    // Library has a file recorded, but its root directory is empty (unmounted disk)
    const missingLibFile = path.join(h.libraryDir, "movies", "Missing", "movie.mkv");
    h.addMovieFile({ title: "Missing Movie", filePath: missingLibFile });
    writeSizedFile(path.join(h.downloadDir, "movies", "SomeMovie", "movie.mkv"), 4000);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([makeItem({ id: "hash-1", name: "SomeMovie", contentPath: "/remote/movies/SomeMovie" })]),
      now: () => NOW_MS,
    });

    expect(report.absentLibraryFolders).toEqual([
      { module: "movies", path: path.join(h.libraryDir, "movies"), files: 1 },
    ]);
    expect(report.entries).toEqual([]);
    expect(report.totalSize).toBe(0);
  });

  test("Rule 7: names unreachable clients, still lists answering clients, and skips leftover folders", async () => {
    const h = makeHarness();
    const okClient = h.addClient({ name: "Working qBit" });
    const downClient = h.addClient({ name: "Down SAB", type: "sabnzbd", baseUrl: "http://down.local" });

    writeSizedFile(path.join(h.downloadDir, "movies", "FromWorking", "movie.mkv"), 2000);
    const leftoverDir = path.join(h.downloadDir, "movies", "MaybeBelongsToDown");
    writeSizedFile(path.join(leftoverDir, "movie.mkv"), 3000);
    setDirOld(leftoverDir);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: (client) => {
        if (client.id === downClient.id) {
          return stubAdapter([], new Error("Connection refused"));
        }
        expect(client.id).toBe(okClient.id);
        return stubAdapter([
          makeItem({ id: "hash-ok", name: "FromWorking", contentPath: "/remote/movies/FromWorking" }),
        ]);
      },
      now: () => NOW_MS,
    });

    expect(report.leftoversSkipped).toBe(true);
    expect(report.unreachableClients).toEqual([{ id: downClient.id, name: "Down SAB", reason: "Connection refused" }]);
    expect(report.entries.map((entry) => entry.name)).toEqual(["FromWorking"]);
  });

  test("skips leftover detection in a category folder that holds loose client files", async () => {
    const h = makeHarness();
    h.addClient();

    const looseFile = path.join(h.downloadDir, "movies", "LooseFile.mkv");
    writeSizedFile(looseFile, 2500);
    setDirOld(path.join(h.downloadDir, "movies"));

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-loose",
            name: "LooseTorrent",
            savePath: "/remote/movies",
            contentPath: "/remote/movies",
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("rejects paths outside client mappings, .. escapes, and intermediate symlinks", async () => {
    const h = makeHarness();
    h.addClient();

    // Outside directory whose basename matches category "movies"
    const outsideMovies = path.join(h.root, "outside", "movies");
    writeSizedFile(path.join(outsideMovies, "PersonalFilm", "film.mkv"), 5000);
    writeSizedFile(path.join(outsideMovies, "PersonalLeftover", "other.mkv"), 4000);
    setDirOld(path.join(outsideMovies, "PersonalLeftover"));
    setDirOld(outsideMovies);

    // Intermediate symlink inside downloads/movies pointing to outside dir
    const linkedParent = path.join(h.downloadDir, "movies", "linked-parent");
    symlinkSync(outsideMovies, linkedParent);

    const items: readonly ClientItem[] = [
      // Unmapped outside path
      makeItem({
        id: "hash-outside",
        name: "PersonalFilm",
        savePath: outsideMovies,
        contentPath: path.join(outsideMovies, "PersonalFilm"),
      }),
      // Traversal out of savePath via ..
      makeItem({
        id: "hash-escape",
        name: "Escape",
        savePath: "/remote/movies",
        contentPath: "/remote/movies/../../outside/movies/PersonalFilm",
      }),
      // Path passing through an intermediate symlink directory
      makeItem({
        id: "hash-midlink",
        name: "ThroughSymlink",
        savePath: "/remote/movies",
        contentPath: "/remote/movies/linked-parent/PersonalFilm",
      }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("shared library/download root with a queued download does not hide other unused torrents", async () => {
    const h = makeHarness();
    const sharedMovies = path.join(h.libraryDir, "movies");
    const client = h.addClient({ pathMapping: [{ remote: "/media", local: h.libraryDir }] });

    writeSizedFile(path.join(sharedMovies, "UnusedMovie", "unused.mkv"), 3000);
    // Queued download storing the shared category folder itself as savePath
    h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-queued",
      releaseTitle: "QueuedMovie",
      category: "movies",
      status: "downloading",
      size: 2000,
      savePath: sharedMovies,
    });

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-unused",
            name: "UnusedMovie",
            savePath: "/media/movies",
            contentPath: "/media/movies/UnusedMovie",
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => entry.name)).toEqual(["UnusedMovie"]);
  });

  test("reconnected library disk unblocks immediately even when stale job_runs recorded it absent", async () => {
    const h = makeHarness();
    h.addClient();
    const libFile = path.join(h.libraryDir, "movies", "Present", "movie.mkv");
    writeSizedFile(libFile, 2000);
    h.addMovieFile({ title: "Present Movie", filePath: libFile });
    writeSizedFile(path.join(h.downloadDir, "movies", "Unused", "unused.mkv"), 3000);

    // Record a stale hourly library.files job run claiming the root was absent
    h.db
      .query(
        `INSERT INTO job_runs (job_name, started_at, finished_at, status, stats, error, created_at)
         VALUES ('library.files', '2027-01-10T11:00:00.000Z', '2027-01-10T11:00:01.000Z', 'success', ?, NULL, '2027-01-10T11:00:00.000Z')`,
      )
      .run(
        JSON.stringify({ gone: 0, absent: [{ module: "movies", path: path.join(h.libraryDir, "movies"), files: 1 }] }),
      );

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter([makeItem({ id: "hash-1", name: "Unused", contentPath: "/remote/movies/Unused" })]),
      now: () => NOW_MS,
    });

    expect(report.absentLibraryFolders).toEqual([]);
    expect(report.entries.map((entry) => entry.name)).toEqual(["Unused"]);
  });

  test("re-imported torrent keeps newest import instead of being overwritten by older deleted import", async () => {
    const h = makeHarness();
    const client = h.addClient();

    const dlFile = path.join(h.downloadDir, "movies", "Reimported", "film.mkv");
    writeSizedFile(dlFile, 3000);
    const libFile = path.join(h.libraryDir, "movies", "Reimported", "film.mkv");
    writeSizedFile(libFile, 3000);

    // Older imported row (no live library file, old timestamp)
    const older = h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-reimport",
      releaseTitle: "Reimported",
      category: "movies",
      status: "imported",
      size: 3000,
    });
    h.db.query("UPDATE downloads SET completed_at = ? WHERE id = ?").run(new Date(OLD_MS).toISOString(), older.id);

    // Newer re-imported row (live library copy!)
    const newer = h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-reimport",
      releaseTitle: "Reimported",
      category: "movies",
      status: "imported",
      size: 3000,
    });
    h.db.query("UPDATE downloads SET completed_at = ? WHERE id = ?").run(new Date(OLD_MS).toISOString(), newer.id);
    h.addMovieFile({ title: "Reimported", filePath: libFile, sourceDownloadId: newer.id });

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-reimport",
            name: "Reimported",
            contentPath: "/remote/movies/Reimported",
            completedAt: undefined,
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => [entry.name, entry.reason, entry.downloadId])).toEqual([
      ["Reimported", "library_copy", newer.id],
    ]);

    // And if the newer re-import completed <24h ago, the older completion time must not bypass Rule 4
    h.db
      .query("UPDATE downloads SET completed_at = ? WHERE id = ?")
      .run(new Date(NOW_MS - 60_000).toISOString(), newer.id);
    const tooRecentReport = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-reimport",
            name: "Reimported",
            contentPath: "/remote/movies/Reimported",
            completedAt: undefined,
          }),
        ]),
      now: () => NOW_MS,
    });
    expect(tooRecentReport.entries).toEqual([]);
  });

  test("protects queued downloads of disabled clients and avoids double-mapping local save paths", async () => {
    const h = makeHarness();
    // Local prefix starts with remote prefix to catch double-prefixing bugs
    const nestedLocal = path.join(h.root, "nested", "local");
    mkdirSync(path.join(nestedLocal, "movies"), { recursive: true });
    const enabled = h.addClient({
      name: "Active qBit",
      pathMapping: [{ remote: path.join(h.root, "nested"), local: nestedLocal }],
    });
    const disabled = h.addClient({
      name: "Disabled SAB",
      type: "sabnzbd",
      baseUrl: "http://disabled.local",
      pathMapping: [{ remote: path.join(h.root, "nested"), local: nestedLocal }],
      enabled: false,
    });

    const disabledQueued = path.join(nestedLocal, "movies", "DisabledQueued");
    writeSizedFile(path.join(disabledQueued, "movie.mkv"), 2500);
    setDirOld(disabledQueued);

    h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: disabled.id,
      clientId: "sab-disabled-1",
      releaseTitle: "DisabledQueued",
      category: "movies",
      status: "completed",
      size: 2500,
      savePath: disabledQueued,
    });

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: (client) => {
        expect(client.id).toBe(enabled.id);
        return stubAdapter([]);
      },
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("never lists a download mount root, category folder, library root, or parent folder as one unused download", async () => {
    const h = makeHarness();
    h.addClient();

    // Put an unrelated file inside /downloads/movies so the category folder itself is non-empty
    writeSizedFile(path.join(h.downloadDir, "movies", "SomeFile.mkv"), 2000);
    setDirOld(path.join(h.downloadDir, "movies"));

    // Also add a library root nested inside downloads to test direct collision with a library root
    const nestedLibRoot = path.join(h.downloadDir, "movies", "LibRoot");
    mkdirSync(nestedLibRoot, { recursive: true });
    writeSizedFile(path.join(nestedLibRoot, "Other.mkv"), 1500);
    setDirOld(nestedLibRoot);
    h.library.addRootFolder("movies", nestedLibRoot);

    const items: readonly ClientItem[] = [
      // Torrent saved directly in /remote whose folder name collides with category "movies"
      makeItem({
        id: "hash-cat-collision",
        name: "movies",
        savePath: "/remote",
        contentPath: "/remote/movies",
      }),
      // Client item with empty savePath pointing directly at the mapped mount root
      makeItem({
        id: "hash-empty-save",
        name: "root",
        savePath: "",
        contentPath: "/remote",
      }),
      // Torrent pointing directly at a library root folder
      makeItem({
        id: "hash-lib-root",
        name: "LibRoot",
        savePath: "/remote/movies",
        contentPath: "/remote/movies/LibRoot",
      }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("unrelated torrent saved in a parent folder outside Cevarr's mapping does not hide leftover folders", async () => {
    const h = makeHarness();
    h.addClient();

    // Non-Cevarr torrent saved in parent of h.downloadDir (h.root), outside /remote -> h.downloadDir mapping
    const otherTorrent = path.join(h.root, "LinuxISO");
    writeSizedFile(path.join(otherTorrent, "debian.iso"), 5000);
    // Genuine leftover inside Cevarr's movies category folder
    const leftoverDir = path.join(h.downloadDir, "movies", "RealLeftover");
    writeSizedFile(path.join(leftoverDir, "old.mkv"), 3000);
    setDirOld(leftoverDir);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-parent-other",
            name: "LinuxISO",
            category: "linux",
            savePath: h.root,
            contentPath: otherTorrent,
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => [entry.name, entry.reason])).toEqual([["RealLeftover", "leftover"]]);
  });

  test("obfuscated SABnzbd subfolder and unrelated loose/pending magnet outside mapping do not hide sibling leftovers", async () => {
    const h = makeHarness();
    h.addClient();

    // Obfuscated SABnzbd job folder inside movies (finishedJobs sets savePath === contentPath === subfolder)
    const obfuscatedDir = path.join(h.downloadDir, "movies", "9a8b7c6d5e4f");
    writeSizedFile(path.join(obfuscatedDir, "9a8b7c6d5e4f.mkv"), 4000);
    setDirOld(obfuscatedDir);

    // Genuine sibling leftover folder in the same movies category folder
    const siblingLeftover = path.join(h.downloadDir, "movies", "SiblingLeftover");
    writeSizedFile(path.join(siblingLeftover, "old.mkv"), 3000);
    setDirOld(siblingLeftover);

    const [sabItem] = finishedJobs(
      {
        slots: [
          {
            nzo_id: "sab-obf-1",
            name: "Some.Movie.2024",
            category: "movies",
            status: "Completed",
            storage: "/remote/movies/9a8b7c6d5e4f/9a8b7c6d5e4f.mkv",
            completed: Math.floor(OLD_MS / 1000),
          },
        ],
      },
      ENGLISH,
    );
    expect(sabItem).toBeDefined();

    // Unrelated loose / pending magnet torrent saved in parent folder h.root outside /remote -> h.downloadDir mapping
    const pendingOutsideMagnet = makeItem({
      id: "hash-magnet-outside",
      name: "",
      category: "linux",
      state: "downloading",
      progress: 0,
      savePath: h.root,
      contentPath: h.root,
    });

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter([...(sabItem === undefined ? [] : [sabItem]), pendingOutsideMagnet]),
      now: () => NOW_MS,
    });

    // Obfuscated SABnzbd subfolder stays protected, while sibling leftover IS listed
    expect(report.entries.map((entry) => [entry.name, entry.reason])).toEqual([["SiblingLeftover", "leftover"]]);
  });

  test("queued download storing a category folder does not hide sibling leftovers, and an older failed row does not hide a re-grabbed torrent", async () => {
    const h = makeHarness();
    const client = h.addClient();
    const moviesCategoryDir = path.join(h.downloadDir, "movies");

    // 1. Active magnet whose DB save_path is still the category folder, while client now knows its own folder
    const activeMagnetDir = path.join(moviesCategoryDir, "ArrivingMagnet");
    writeSizedFile(path.join(activeMagnetDir, "part.mkv"), 2000);
    h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-magnet",
      releaseTitle: "ArrivingMagnet",
      category: "movies",
      status: "downloading",
      size: 2000,
      savePath: moviesCategoryDir,
    });

    // Sibling leftover folder in the same category folder -> MUST still be listed
    const siblingLeftover = path.join(moviesCategoryDir, "OldLeftover");
    writeSizedFile(path.join(siblingLeftover, "old.mkv"), 3000);
    setDirOld(siblingLeftover);

    // 2. Torrent that failed once earlier, then succeeded and was re-grabbed/imported as a library copy
    const regrabDir = path.join(moviesCategoryDir, "RegrabbedFilm");
    writeSizedFile(path.join(regrabDir, "film.mkv"), 4000);
    const libCopy = path.join(h.libraryDir, "movies", "RegrabbedFilm", "film.mkv");
    writeSizedFile(libCopy, 4000);

    // Older failed row for the same torrent hash
    h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-regrab",
      releaseTitle: "RegrabbedFilm",
      category: "movies",
      status: "failed",
      size: 4000,
      savePath: regrabDir,
    });
    // Newer imported row for the same torrent hash
    const importedRow = h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-regrab",
      releaseTitle: "RegrabbedFilm",
      category: "movies",
      status: "imported",
      size: 4000,
      savePath: regrabDir,
    });
    h.addMovieFile({ title: "Regrabbed Film", filePath: libCopy, sourceDownloadId: importedRow.id });

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-magnet",
            name: "ArrivingMagnet",
            state: "downloading",
            progress: 0.5,
            savePath: "/remote/movies",
            contentPath: "/remote/movies/ArrivingMagnet",
          }),
          makeItem({
            id: "hash-regrab",
            name: "RegrabbedFilm",
            savePath: "/remote/movies",
            contentPath: "/remote/movies/RegrabbedFilm",
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => [entry.name, entry.reason])).toEqual([
      ["RegrabbedFilm", "library_copy"],
      ["OldLeftover", "leftover"],
    ]);
  });

  test("download that finishes importing while clients are answering is not listed as unused", async () => {
    const h = makeHarness();
    const client = h.addClient();

    const dlFile = path.join(h.downloadDir, "movies", "ImportingNow", "film.mkv");
    writeSizedFile(dlFile, 4000);
    const waitingRow = h.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      clientId: "hash-importing",
      releaseTitle: "ImportingNow",
      category: "movies",
      status: "completed",
      size: 4000,
      savePath: path.dirname(dlFile),
    });

    const baseAdapter = stubAdapter([
      makeItem({ id: "hash-importing", name: "ImportingNow", contentPath: "/remote/movies/ImportingNow" }),
    ]);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => ({
        ...baseAdapter,
        async list(): Promise<readonly ClientItem[]> {
          // Simulate Cevarr's poller or manual import finishing mid-client-query
          const libFile = path.join(h.libraryDir, "movies", "ImportingNow", "film.mkv");
          mkdirSync(path.dirname(libFile), { recursive: true });
          linkSync(dlFile, libFile);
          h.db.query("UPDATE downloads SET status = 'imported' WHERE id = ?").run(waitingRow.id);
          h.addMovieFile({ title: "Importing Now", filePath: libFile, sourceDownloadId: waitingRow.id });
          return baseAdapter.list();
        },
      }),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("symlinked library root prevents scanning its target download category folder as leftovers", async () => {
    const h = makeHarness();
    h.addClient();

    // README Quick Start layout: library root is a symlink pointing to the download category folder
    const symlinkedLibRoot = path.join(h.root, "symlink-movies");
    const dlMovies = path.join(h.downloadDir, "movies");
    symlinkSync(dlMovies, symlinkedLibRoot);
    h.library.addRootFolder("movies", symlinkedLibRoot);

    const liveMovieDir = path.join(dlMovies, "Metropolis (1927)");
    writeSizedFile(path.join(liveMovieDir, "Metropolis.en.srt"), 500);
    setDirOld(liveMovieDir);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () => stubAdapter([]),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("ignores .sample.mkv and hidden .unwanted files while keeping Sample.-prefixed folders partly used", async () => {
    const h = makeHarness();
    h.addClient({
      categoryMap: [
        { module: "movies", category: "movies" },
        { module: "tv", category: "tv" },
        { module: "music", category: "music" },
      ],
    });
    const musicLib = path.join(h.libraryDir, "music");
    mkdirSync(musicLib, { recursive: true });
    mkdirSync(path.join(h.downloadDir, "music"), { recursive: true });
    h.library.addRootFolder("music", musicLib);

    // 1. Hardlinked movie with a `.sample.mkv` clip -> NOT listed
    const movieDir = path.join(h.downloadDir, "movies", "Inception.2010");
    const movieMain = path.join(movieDir, "Inception.2010.mkv");
    writeSizedFile(movieMain, 5000);
    writeSizedFile(path.join(movieDir, "Inception.2010.1080p-GRP.sample.mkv"), 400);
    const movieLib = path.join(h.libraryDir, "movies", "Inception", "Inception.mkv");
    mkdirSync(path.dirname(movieLib), { recursive: true });
    linkSync(movieMain, movieLib);
    h.addMovieFile({ title: "Inception", filePath: movieLib });

    // 2. Hardlinked TV pack with qBittorrent hidden `.unwanted/S01E02.mkv` stub -> NOT listed
    const packDir = path.join(h.downloadDir, "tv", "MiniPack");
    const ep1 = path.join(packDir, "S01E01.mkv");
    writeSizedFile(ep1, 4000);
    writeSizedFile(path.join(packDir, ".unwanted", "S01E02.mkv"), 300);
    const ep1Lib = path.join(h.libraryDir, "tv", "Mini Show", "S01E01.mkv");
    mkdirSync(path.dirname(ep1Lib), { recursive: true });
    linkSync(ep1, ep1Lib);
    h.addSeriesFile({ title: "Mini Show", filePath: ep1Lib });

    // 3. Album folder starting with `Sample.` with 1 hardlinked track + 1 unlinked track -> MUST be listed as partly_used
    const albumDir = path.join(h.downloadDir, "music", "Sample.Artist-Album");
    const track1 = path.join(albumDir, "01-First.flac");
    const track2 = path.join(albumDir, "02-Second.flac");
    writeSizedFile(track1, 3000);
    writeSizedFile(track2, 2000);
    const track1Lib = path.join(musicLib, "Sample Artist", "01-First.flac");
    mkdirSync(path.dirname(track1Lib), { recursive: true });
    linkSync(track1, track1Lib);
    const albumItemId = Number(
      h.db
        .query(
          `INSERT INTO items (module, type, title, sort_title, year, overview, provider, provider_id, folder_path, status, monitor, created_at, updated_at)
           VALUES ('music', 'album', 'Sample Album', 'sample album', 2024, '', 'musicbrainz', 'mb-1', ?, 'available', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(path.dirname(track1Lib)).lastInsertRowid,
    );
    h.db
      .query(
        `INSERT INTO media_files (item_id, path, relative_path, size, quality, source_download_id, imported_at)
         VALUES (?, ?, '01-First.flac', 3000, 'FLAC', NULL, '2026-01-01T00:00:00.000Z')`,
      )
      .run(albumItemId, track1Lib);

    const items: readonly ClientItem[] = [
      makeItem({ id: "hash-inc", name: "Inception.2010", contentPath: "/remote/movies/Inception.2010" }),
      makeItem({
        id: "hash-mini",
        name: "MiniPack",
        category: "tv",
        savePath: "/remote/tv",
        contentPath: "/remote/tv/MiniPack",
      }),
      makeItem({
        id: "hash-sample-album",
        name: "Sample.Artist-Album",
        category: "music",
        savePath: "/remote/music",
        contentPath: "/remote/music/Sample.Artist-Album",
      }),
    ];

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies", "tv", "music"],
      adapterFor: () => stubAdapter(items),
      now: () => NOW_MS,
    });

    expect(report.entries.map((entry) => [entry.name, entry.reason, entry.reclaimableSize])).toEqual([
      ["Sample.Artist-Album", "partly_used", 2000],
    ]);
  });

  test("protects library folders behind a symlinked parent of the download root from leftover and torrent listings", async () => {
    const h = makeHarness();
    // Simulate `/data -> /mnt/pool/data` (or Fedora `/home -> /var/home`): download root accessed via parent symlink
    const realPool = path.join(h.root, "real-pool");
    const realDl = path.join(realPool, "downloads");
    const realMoviesCat = path.join(realDl, "movies");
    mkdirSync(realMoviesCat, { recursive: true });
    const symlinkParent = path.join(h.root, "via-link");
    symlinkSync(realPool, symlinkParent);
    const linkedDl = path.join(symlinkParent, "downloads");

    h.addClient({ pathMapping: [{ remote: "/remote", local: linkedDl }] });

    // 1. README symlink layout pointing to realMoviesCat -> live folder inside must NOT appear as leftover
    const readmeLibLink = path.join(h.root, "cevarr-movies");
    symlinkSync(realMoviesCat, readmeLibLink);
    h.library.addRootFolder("movies", readmeLibLink);
    const liveMovieDir = path.join(realMoviesCat, "Metropolis (1927)");
    writeSizedFile(path.join(liveMovieDir, "Metropolis.en.srt"), 500);
    setDirOld(liveMovieDir);

    // 2. Torrent pointing directly at a nested library root accessed via parent symlink -> must NOT appear as unused
    const nestedLibReal = path.join(realMoviesCat, "NestedLib");
    mkdirSync(nestedLibReal, { recursive: true });
    writeSizedFile(path.join(nestedLibReal, "film.mkv"), 3000);
    setDirOld(nestedLibReal);
    h.library.addRootFolder("movies", nestedLibReal);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({
            id: "hash-via-parent-link",
            name: "NestedLib",
            savePath: "/remote/movies",
            contentPath: "/remote/movies/NestedLib",
          }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.entries).toEqual([]);
  });

  test("unmounted library root of a disabled module does not lock out active modules", async () => {
    const h = makeHarness();
    h.addClient();

    // Disabled `music` module has an empty/unmounted root with a recorded DB file
    const unmountedMusic = path.join(h.libraryDir, "music-unmounted");
    mkdirSync(unmountedMusic, { recursive: true });
    h.library.addRootFolder("music", unmountedMusic);
    const musicItemId = Number(
      h.db
        .query(
          `INSERT INTO items (module, type, title, sort_title, year, overview, provider, provider_id, folder_path, status, monitor, created_at, updated_at)
           VALUES ('music', 'album', 'Offline Album', 'offline album', 2020, '', 'musicbrainz', 'mb-off', ?, 'available', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(unmountedMusic).lastInsertRowid,
    );
    h.db
      .query(
        `INSERT INTO media_files (item_id, path, relative_path, size, quality, source_download_id, imported_at)
         VALUES (?, ?, '01.flac', 1000, 'FLAC', NULL, '2026-01-01T00:00:00.000Z')`,
      )
      .run(musicItemId, path.join(unmountedMusic, "Artist", "01.flac"));

    // Active `movies` module has a healthy unused torrent
    writeSizedFile(path.join(h.downloadDir, "movies", "ActiveUnused", "film.mkv"), 3500);

    const report = await listUnusedDownloads({
      db: h.db,
      library: h.library,
      downloads: h.downloads,
      activeModules: ["movies"],
      adapterFor: () =>
        stubAdapter([
          makeItem({ id: "hash-active", name: "ActiveUnused", contentPath: "/remote/movies/ActiveUnused" }),
        ]),
      now: () => NOW_MS,
    });

    expect(report.absentLibraryFolders).toEqual([]);
    expect(report.entries.map((entry) => entry.name)).toEqual(["ActiveUnused"]);
  });

  test("createPathOverlapIndex matches exact, ancestor, and descendant paths in linear time", () => {
    const paths = Array.from({ length: 2000 }, (_, i) => `/downloads/movies/Release-${String(i)}`);
    const start = performance.now();
    const index = createPathOverlapIndex(paths);
    expect(index.overlaps("/downloads/movies/Release-42")).toBe(true);
    expect(index.overlaps("/downloads/movies/Release-42/sub/file.mkv")).toBe(true);
    expect(index.overlaps("/downloads/movies")).toBe(true);
    expect(index.overlaps("/downloads/movies/Release-4200")).toBe(false);
    expect(index.overlaps("/downloads/movies2")).toBe(false);
    for (let i = 0; i < 2000; i += 1) {
      expect(index.overlaps(`/downloads/movies/Other-${String(i)}`)).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});
