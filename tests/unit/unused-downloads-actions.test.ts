import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClientItem, DownloadClient } from "../../src/core/downloads/client";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import {
  deleteUnusedDownloads,
  encodeDeleteSnapshot,
  parseDeleteSnapshot,
} from "../../src/core/downloads/unused-actions";
import { listUnusedDownloads } from "../../src/core/downloads/unused-downloads";
import { removeTreeWithoutFollowingSymlinks } from "../../src/core/downloads/unused-fs";
import {
  isKeptUnusedKey,
  keepUnusedEntry,
  listKeptUnused,
  unkeepUnusedEntry,
} from "../../src/core/downloads/unused-kept";
import { readVideoFiles } from "../../src/core/import/video-files";
import { createLibraryRepository } from "../../src/core/library/repository";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const OLD_MS = NOW_MS - 48 * 60 * 60 * 1000;
const OLD_DATE = new Date(OLD_MS);

function makeEnv(): {
  readonly testDb: TestDatabase;
  readonly root: string;
  readonly moviesLib: string;
  readonly downloadsDir: string;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
} {
  const testDb = createTestDatabase("cevarr-unused-act-");
  runMigrations(testDb.db, loadCoreMigrations());
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-unused-act-fs-"));
  cleanups.push(() => {
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });
  const moviesLib = path.join(root, "lib-movies");
  const downloadsDir = path.join(root, "downloads");
  mkdirSync(moviesLib, { recursive: true });
  mkdirSync(path.join(downloadsDir, "movies"), { recursive: true });
  const library = createLibraryRepository(testDb.db);
  const downloads = createDownloadRepository(testDb.db);
  library.addRootFolder("movies", moviesLib);
  return { testDb, root, moviesLib, downloadsDir, library, downloads };
}

function addMovieWithFile(
  db: TestDatabase["db"],
  input: { readonly title: string; readonly providerId: string; readonly filePath: string; readonly size?: number },
): number {
  const itemId = Number(
    db
      .query(
        `INSERT INTO items (module, type, title, sort_title, year, overview, provider, provider_id, folder_path, status, monitor, created_at, updated_at)
         VALUES ('movies', 'movie', ?, ?, 2024, '', 'tmdb', ?, ?, 'available', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(input.title, input.title.toLowerCase(), input.providerId, path.dirname(input.filePath)).lastInsertRowid,
  );
  db.query(
    `INSERT INTO media_files (item_id, path, relative_path, size, quality, imported_at)
     VALUES (?, ?, ?, ?, '1080p', '2026-01-01T00:00:00.000Z')`,
  ).run(itemId, input.filePath, path.basename(input.filePath), input.size ?? 2048);
  return itemId;
}

function writeOldFile(filePath: string, bytes = 1024): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
  utimesSync(filePath, OLD_DATE, OLD_DATE);
}

function makeCompletedItem(
  overrides: Partial<ClientItem> & Pick<ClientItem, "id" | "name" | "contentPath">,
): ClientItem {
  return {
    state: "completed",
    error: "",
    progress: 1,
    numSeeders: 0,
    numPeers: 0,
    savePath: "/dl/movies",
    category: "movies",
    finishedSeeding: false,
    completedAt: OLD_MS,
    ...overrides,
  };
}

function stubAdapter(
  items: readonly ClientItem[],
  hooks?: {
    readonly onLogin?: () => Promise<void> | void;
    readonly onRemove?: (id: string, deleteFiles: boolean) => Promise<void> | void;
  },
): DownloadClient {
  return {
    login: async () => {
      await hooks?.onLogin?.();
    },
    add: async () => {
      await Promise.resolve();
      return "x";
    },
    list: async () => {
      await Promise.resolve();
      return items;
    },
    ensureCategory: async () => {
      await Promise.resolve();
    },
    pause: async () => {
      await Promise.resolve();
    },
    resume: async () => {
      await Promise.resolve();
    },
    remove: async (id, deleteFiles) => {
      await hooks?.onRemove?.(id, deleteFiles);
    },
    capture: async () => {
      await Promise.resolve();
      return null;
    },
    restore: async () => {
      await Promise.resolve();
    },
  };
}

const emptyAdapter = (): DownloadClient => stubAdapter([]);

describe("unused download actions (Issue #169 Step 2)", () => {
  test("Rule 8: removeTreeWithoutFollowingSymlinks unlinks symlinks without touching targets and refuses escapes", async () => {
    const { root, moviesLib, downloadsDir } = makeEnv();
    const secretFile = path.join(root, "outside-secret.mkv");
    writeOldFile(secretFile);
    const outsideDir = path.join(root, "outside-dir");
    const outsideNested = path.join(outsideDir, "keep-me.mkv");
    writeOldFile(outsideNested);

    const leftover = path.join(downloadsDir, "movies", "LeftoverWithLink");
    writeOldFile(path.join(leftover, "unused.mkv"));
    symlinkSync(outsideDir, path.join(leftover, "escape-dir"));
    symlinkSync(secretFile, path.join(leftover, "escape-file"));

    const protectedContainers = new Set([downloadsDir, path.join(downloadsDir, "movies"), moviesLib]);
    await removeTreeWithoutFollowingSymlinks({
      baseRoot: downloadsDir,
      targetPath: leftover,
      protectedContainers,
    });
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(secretFile)).toBe(true);
    expect(existsSync(outsideNested)).toBe(true);

    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: path.join(downloadsDir, "movies"),
        protectedContainers,
      }),
    ).rejects.toThrow("protected");
    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: outsideDir,
        protectedContainers,
      }),
    ).rejects.toThrow("outside");

    const linkTarget = path.join(downloadsDir, "movies", "TopLevelLink");
    symlinkSync(outsideDir, linkTarget);
    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: linkTarget,
        protectedContainers,
      }),
    ).rejects.toThrow("symbolic link");
    expect(existsSync(outsideNested)).toBe(true);
  });

  test("SABnzbd deletion works in Quick Start symlink layout and deletes files before removing client history", async () => {
    const testDb = createTestDatabase("cevarr-quickstart-sab-");
    runMigrations(testDb.db, loadCoreMigrations());
    const root = mkdtempSync(path.join(tmpdir(), "cevarr-quickstart-sab-fs-"));
    cleanups.push(() => {
      testDb.close();
      rmSync(root, { recursive: true, force: true });
    });

    const downloadsDir = path.join(root, "downloads");
    const dlMovies = path.join(downloadsDir, "movies");
    mkdirSync(dlMovies, { recursive: true });
    // Quick Start README layout: library root is a symlink pointing to downloads/movies.
    const libLink = path.join(root, "movies");
    symlinkSync(dlMovies, libLink);

    const library = createLibraryRepository(testDb.db);
    const downloads = createDownloadRepository(testDb.db);
    library.addRootFolder("movies", libLink);
    downloads.createDownloadClient({
      name: "SAB",
      type: "sabnzbd",
      baseUrl: "http://127.0.0.1:8085",
      username: "",
      password: "key",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const importedFile = path.join(dlMovies, "ImportedMovie", "film.mkv");
    writeOldFile(importedFile, 2048);
    addMovieWithFile(testDb.db, {
      title: "Imported Movie",
      providerId: "1",
      filePath: path.join(libLink, "ImportedMovie", "film.mkv"),
      size: 2048,
    });

    const sabUnusedDir = path.join(dlMovies, "OldUsenet");
    const sabUnusedFile = path.join(sabUnusedDir, "unused.mkv");
    writeOldFile(sabUnusedFile, 4096);

    const sabBlockedDir = path.join(dlMovies, "BadLinkUsenet");
    const sabBlockedFile = path.join(sabBlockedDir, "movie.mkv");
    writeOldFile(sabBlockedFile, 2048);

    const items = [
      makeCompletedItem({ id: "sab-ok", name: "OldUsenet", contentPath: "/dl/movies/OldUsenet" }),
      makeCompletedItem({ id: "sab-fail", name: "BadLinkUsenet", contentPath: "/dl/movies/BadLinkUsenet" }),
    ];

    const events: string[] = [];
    let removeCalledForFail = false;
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, {
        onRemove: (id) => {
          events.push(`remove:${id}:exists=${String(existsSync(sabUnusedDir))}`);
          if (id === "sab-fail") {
            removeCalledForFail = true;
          }
          if (id === "sab-ok") {
            // Swap BadLinkUsenet into a symlink right after sab-ok finishes so disk delete throws on sab-fail.
            rmSync(sabBlockedDir, { recursive: true, force: true });
            symlinkSync(path.join(dlMovies, "ImportedMovie"), sabBlockedDir);
          }
        },
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    expect(initial.entries.map((e) => e.name).toSorted()).toEqual(["BadLinkUsenet", "OldUsenet"]);

    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      initial.entries
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .toReversed()
        .map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(outcome.deleted.map((d) => d.name)).toEqual(["OldUsenet"]);
    // Disk files were already deleted BEFORE SABnzbd history remove ran.
    expect(events).toEqual(["remove:sab-ok:exists=false"]);
    expect(existsSync(sabUnusedDir)).toBe(false);
    // When disk check/delete fails on sab-fail, SABnzbd history was NOT removed.
    expect(removeCalledForFail).toBe(false);
    expect(outcome.stayed.map((s) => s.name)).toEqual(["BadLinkUsenet"]);
    expect(existsSync(importedFile)).toBe(true);
  });

  test("Rule 5 across await: imports, keeps, and queue rows added mid-recheck or mid-batch protect the download", async () => {
    const { testDb, moviesLib, downloadsDir, library, downloads } = makeEnv();
    const client = downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const f1 = path.join(downloadsDir, "movies", "First", "first.mkv");
    const f2 = path.join(downloadsDir, "movies", "Second", "second.mkv");
    const f3 = path.join(downloadsDir, "movies", "Third", "third.mkv");
    const f4 = path.join(downloadsDir, "movies", "Fourth", "fourth.mkv");
    for (const file of [f1, f2, f3, f4]) {
      writeOldFile(file, 2048);
    }

    const items: ClientItem[] = [
      makeCompletedItem({ id: "h1", name: "First", contentPath: "/dl/movies/First" }),
      makeCompletedItem({ id: "h2", name: "Second", contentPath: "/dl/movies/Second" }),
      makeCompletedItem({ id: "h3", name: "Third", contentPath: "/dl/movies/Third" }),
      makeCompletedItem({ id: "h4", name: "Fourth", contentPath: "/dl/movies/Fourth" }),
    ];

    const removedHashes: string[] = [];
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, {
        onRemove: (id) => {
          removedHashes.push(id);
        },
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    expect(initial.entries).toHaveLength(4);
    const ordered = ["First", "Second", "Third", "Fourth"].map((name) => {
      const found = initial.entries.find((e) => e.name === name);
      if (found === undefined) {
        throw new Error(`missing ${name}`);
      }
      return found;
    });

    // Inject mutations right after inspectDownloadPath (during `now()` inside recheckEntryBeforeDelete):
    // call 1 = scanUnusedDownloads, call 2 = First (let delete), call 3 = Second (import into media_files),
    // call 4 = Second retry (still sees import), call 5 = Third (mark kept), call 6 = Fourth (queue in downloads).
    let nowCalls = 0;
    const raceNow = (): number => {
      nowCalls += 1;
      if (nowCalls === 3) {
        const libPath = path.join(moviesLib, "Second", "second.mkv");
        mkdirSync(path.dirname(libPath), { recursive: true });
        linkSync(f2, libPath);
        addMovieWithFile(testDb.db, { title: "Second", providerId: "99", filePath: libPath, size: 2048 });
      } else if (nowCalls === 5) {
        const third = ordered.at(2);
        if (third !== undefined) {
          keepUnusedEntry(testDb.db, third);
        }
      } else if (nowCalls === 6) {
        downloads.createDownload({
          itemId: null,
          episodeId: null,
          indexerId: null,
          downloadClientId: client.id,
          clientId: "h4",
          releaseTitle: "Fourth",
          category: "movies",
          status: "completed",
          size: 2048,
          savePath: "/dl/movies/Fourth",
        });
      }
      return NOW_MS;
    };

    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: raceNow },
      ordered.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(outcome.diskAbsent).toBe(false);
    expect(removedHashes).toEqual(["h1"]);
    expect(outcome.deleted.map((d) => d.name)).toEqual(["First"]);
    expect(outcome.stayed.map((s) => s.name)).toEqual(["Second", "Third", "Fourth"]);
  });

  test("re-check rejects relocated/missing download paths and newly modified (<24h) leftover folders", async () => {
    const { testDb, root, downloadsDir, library, downloads } = makeEnv();
    downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const firstDir = path.join(downloadsDir, "movies", "First");
    const movedDir = path.join(downloadsDir, "movies", "MovedTorrent");
    const relocatedDest = path.join(root, "relocated-movie");
    const freshLeftover = path.join(downloadsDir, "movies", "FreshLeftover");
    writeOldFile(path.join(firstDir, "a.mkv"), 2048);
    writeOldFile(path.join(movedDir, "b.mkv"), 2048);
    writeOldFile(path.join(freshLeftover, "old.mkv"), 1024);
    utimesSync(freshLeftover, OLD_DATE, OLD_DATE);

    const items = [
      makeCompletedItem({ id: "h1", name: "First", contentPath: "/dl/movies/First" }),
      makeCompletedItem({ id: "h2", name: "MovedTorrent", contentPath: "/dl/movies/MovedTorrent" }),
    ];

    const removedHashes: string[] = [];
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, {
        onRemove: (id) => {
          removedHashes.push(id);
          if (id === "h1") {
            // Relocate MovedTorrent before h2 is checked, and write a new file into FreshLeftover.
            renameSync(movedDir, relocatedDest);
            const newFile = path.join(freshLeftover, "just-arrived.mkv");
            writeFileSync(newFile, "new");
            utimesSync(newFile, new Date(NOW_MS - 60_000), new Date(NOW_MS - 60_000));
          }
        },
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    const ordered = ["First", "MovedTorrent", "FreshLeftover"].map((name) => {
      const found = initial.entries.find((e) => e.name === name);
      if (found === undefined) {
        throw new Error(`missing ${name}`);
      }
      return found;
    });

    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      ordered.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(removedHashes).toEqual(["h1"]);
    expect(outcome.deleted.map((d) => d.name)).toEqual(["First"]);
    expect(outcome.stayed).toEqual([
      { name: "MovedTorrent", reason: "Its files are no longer at that path." },
      { name: "FreshLeftover", reason: "Files in this folder changed less than a day ago." },
    ]);
    expect(existsSync(relocatedDest)).toBe(true);
    expect(existsSync(freshLeftover)).toBe(true);
  });

  test("cross-seeded torrents preserve shared files while another torrent remains and delete files on the last one", async () => {
    const { testDb, downloadsDir, library, downloads } = makeEnv();
    downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const sharedDir = path.join(downloadsDir, "movies", "CrossSeedFilm");
    writeOldFile(path.join(sharedDir, "film.mkv"), 4096);

    const items = [
      makeCompletedItem({ id: "h-a", name: "CrossSeed A", contentPath: "/dl/movies/CrossSeedFilm" }),
      makeCompletedItem({ id: "h-b", name: "CrossSeed B", contentPath: "/dl/movies/CrossSeedFilm" }),
    ];

    const calls: { readonly id: string; readonly deleteFiles: boolean }[] = [];
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, {
        onRemove: (id, deleteFiles) => {
          calls.push({ id, deleteFiles });
        },
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    const entryA = initial.entries.find((e) => e.name === "CrossSeed A");
    const entryB = initial.entries.find((e) => e.name === "CrossSeed B");
    if (entryA === undefined || entryB === undefined) {
      throw new Error("missing cross-seeded entries");
    }

    // 1. Keep B and delete only A -> deleteFiles MUST be false and freed = 0 so B keeps its data!
    keepUnusedEntry(testDb.db, entryB);
    const singleOutcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      [{ key: entryA.key, reason: entryA.reason, usedFileCount: entryA.usedFileCount }],
    );
    expect(calls).toEqual([{ id: "h-a", deleteFiles: false }]);
    expect(singleOutcome.deleted).toEqual([{ name: "CrossSeed A", reclaimableSize: 0, filesDeleted: false }]);

    // 2. Unkeep B and delete BOTH A and B in one batch -> A keeps files (false), then last one B deletes files (true)!
    calls.length = 0;
    unkeepUnusedEntry(testDb.db, entryB.key);
    const bothOutcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      [
        { key: entryA.key, reason: entryA.reason, usedFileCount: entryA.usedFileCount },
        { key: entryB.key, reason: entryB.reason, usedFileCount: entryB.usedFileCount },
      ],
    );
    expect(calls).toEqual([
      { id: "h-a", deleteFiles: false },
      { id: "h-b", deleteFiles: true },
    ]);
    expect(bothOutcome.deleted).toEqual([
      { name: "CrossSeed A", reclaimableSize: 0, filesDeleted: false },
      { name: "CrossSeed B", reclaimableSize: 4096, filesDeleted: true },
    ]);
  });

  test("Rule 8: readVideoFiles never follows symbolic links inside a download folder", () => {
    const { root, downloadsDir } = makeEnv();
    const outsideFile = path.join(root, "outside-secret.mkv");
    const outsideDir = path.join(root, "outside-sub");
    const outsideNested = path.join(outsideDir, "nested-secret.mkv");
    writeOldFile(outsideFile, 2048);
    writeOldFile(outsideNested, 2048);

    const downloadFolder = path.join(downloadsDir, "movies", "SymlinkTrick");
    const realFile = path.join(downloadFolder, "Real.Movie.2024.1080p.mkv");
    writeOldFile(realFile, 4096);
    symlinkSync(outsideFile, path.join(downloadFolder, "Linked.Movie.2024.1080p.mkv"));
    symlinkSync(outsideDir, path.join(downloadFolder, "LinkedDir"));

    const found = readVideoFiles(downloadFolder, "Real Movie");
    expect(found.map((entry) => entry.path)).toEqual([realFile]);

    const topLink = path.join(downloadsDir, "movies", "TopSymlink");
    symlinkSync(outsideDir, topLink);
    expect(readVideoFiles(topLink, "Nested Secret")).toEqual([]);
  });

  test("batch deletion logs in once per client and halts immediately if a library disk goes absent mid-batch", async () => {
    const { testDb, moviesLib, downloadsDir, library, downloads } = makeEnv();
    downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const libFile1 = path.join(moviesLib, "Lib1", "a.mkv");
    const libFile2 = path.join(moviesLib, "Lib2", "b.mkv");
    writeOldFile(libFile1, 2048);
    writeOldFile(libFile2, 2048);
    addMovieWithFile(testDb.db, { title: "Lib 1", providerId: "1", filePath: libFile1 });
    addMovieWithFile(testDb.db, { title: "Lib 2", providerId: "2", filePath: libFile2 });

    const items: ClientItem[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const name = `Batch-${String(index)}`;
      writeOldFile(path.join(downloadsDir, "movies", name, "film.mkv"), 1024);
      items.push(makeCompletedItem({ id: `h-${String(index)}`, name, contentPath: `/dl/movies/${name}` }));
    }

    let logins = 0;
    const removed: string[] = [];
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, {
        onLogin: () => {
          logins += 1;
        },
        onRemove: (id) => {
          removed.push(id);
        },
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    logins = 0;
    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      initial.entries.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(outcome.deleted).toHaveLength(5);
    expect(removed).toHaveLength(5);
    expect(logins).toBe(1);

    // Mid-batch disk unmount halts immediately via root probes + full re-index.
    const unmountRemoved: string[] = [];
    const unmountAdapter = (): DownloadClient =>
      stubAdapter(items, {
        onRemove: (id) => {
          unmountRemoved.push(id);
          // Simulate NAS unmount emptying moviesLib right after the first delete!
          rmSync(path.join(moviesLib, "Lib1"), { recursive: true, force: true });
          rmSync(path.join(moviesLib, "Lib2"), { recursive: true, force: true });
        },
      });
    const halted = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor: unmountAdapter, now: () => NOW_MS },
      initial.entries.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(halted.diskAbsent).toBe(true);
    expect(halted.deleted).toHaveLength(1);
    expect(unmountRemoved).toHaveLength(1);
  });

  test("hardlinked partly_used entry deletes while preserving library hardlink; symlink-from-library is blocked as in-place", async () => {
    const { testDb, moviesLib, downloadsDir, library, downloads } = makeEnv();
    downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    const hardlinkDir = path.join(downloadsDir, "movies", "HardlinkedPack");
    const dlUsed = path.join(hardlinkDir, "used.mkv");
    const dlUnused = path.join(hardlinkDir, "unused.mkv");
    writeOldFile(dlUsed, 2048);
    writeOldFile(dlUnused, 1024);
    utimesSync(hardlinkDir, OLD_DATE, OLD_DATE);
    const libHardlink = path.join(moviesLib, "MovieA", "used.mkv");
    mkdirSync(path.dirname(libHardlink), { recursive: true });
    linkSync(dlUsed, libHardlink);
    addMovieWithFile(testDb.db, { title: "Movie A", providerId: "1", filePath: libHardlink, size: 2048 });

    const symlinkDir = path.join(downloadsDir, "movies", "SymlinkedPack");
    const dlTarget = path.join(symlinkDir, "target.mkv");
    const dlOther = path.join(symlinkDir, "other.mkv");
    writeOldFile(dlTarget, 2048);
    writeOldFile(dlOther, 1024);
    utimesSync(symlinkDir, OLD_DATE, OLD_DATE);
    const libSymlink = path.join(moviesLib, "MovieB", "target.mkv");
    mkdirSync(path.dirname(libSymlink), { recursive: true });
    symlinkSync(dlTarget, libSymlink);
    addMovieWithFile(testDb.db, { title: "Movie B", providerId: "2", filePath: libSymlink, size: 2048 });

    const report = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor: emptyAdapter,
      now: () => NOW_MS,
    });
    const hardlinkEntry = report.entries.find((e) => e.name === "HardlinkedPack");
    const symlinkEntry = report.entries.find((e) => e.name === "SymlinkedPack");
    expect(hardlinkEntry?.inPlaceUsed).toBe(false);
    expect(symlinkEntry?.inPlaceUsed).toBe(true);

    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads, activeModules: ["movies"], adapterFor: emptyAdapter, now: () => NOW_MS },
      report.entries.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(outcome.deleted.map((d) => d.name)).toEqual(["HardlinkedPack"]);
    expect(outcome.stayed.map((s) => s.name)).toEqual(["SymlinkedPack"]);
    expect(existsSync(hardlinkDir)).toBe(false);
    expect(existsSync(libHardlink)).toBe(true);
    expect(existsSync(dlTarget)).toBe(true);
  });

  test("keepUnusedEntry, unkeepUnusedEntry, and snapshot parser validate inputs cleanly", () => {
    const { testDb } = makeEnv();
    expect(parseDeleteSnapshot("not-json")).toBeNull();
    expect(parseDeleteSnapshot(JSON.stringify(["k", "bogus", 0]))).toBeNull();
    expect(parseDeleteSnapshot(JSON.stringify(["k", "unused", -1]))).toBeNull();
    const encoded = encodeDeleteSnapshot({ key: "leftover:/a/b", reason: "leftover", usedFileCount: 0 });
    expect(parseDeleteSnapshot(encoded)).toEqual({ key: "leftover:/a/b", reason: "leftover", usedFileCount: 0 });

    const added = keepUnusedEntry(testDb.db, {
      key: "leftover:/dl/a",
      kind: "leftover",
      name: "Folder A",
      path: "/dl/a",
      clientId: null,
      externalId: null,
    });
    expect(added).toBe(true);
    expect(isKeptUnusedKey(testDb.db, "leftover:/dl/a")).toBe(true);
    expect(isKeptUnusedKey(testDb.db, "leftover:/dl/other")).toBe(false);
    expect(listKeptUnused(testDb.db)).toHaveLength(1);
    const removed = unkeepUnusedEntry(testDb.db, "leftover:/dl/a");
    expect(removed?.name).toBe("Folder A");
    expect(isKeptUnusedKey(testDb.db, "leftover:/dl/a")).toBe(false);
    expect(listKeptUnused(testDb.db)).toHaveLength(0);
    expect(unkeepUnusedEntry(testDb.db, "leftover:/dl/a")).toBeNull();
  });

  test("batch deletion skips full downloads-table scans per item and caches missing client realpaths", async () => {
    const { testDb, downloadsDir, library, downloads } = makeEnv();
    const client = downloads.createDownloadClient({
      name: "qBit",
      type: "qbittorrent",
      baseUrl: "http://127.0.0.1:8080",
      username: "admin",
      password: "secret",
      categoryMap: [{ module: "movies", category: "movies" }],
      pathMapping: [{ remote: "/dl", local: downloadsDir }],
      enabled: true,
    });

    // Seed historical imported/failed rows (must NOT block deletion or trigger per-item listDownloads scans).
    for (let index = 0; index < 25; index += 1) {
      downloads.createDownload({
        itemId: null,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        clientId: `hist-${String(index)}`,
        releaseTitle: `History ${String(index)}`,
        category: "movies",
        status: index % 2 === 0 ? "imported" : "failed",
        size: 1024,
        savePath: "/dl/movies",
      });
    }

    const items: ClientItem[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const name = `Clean-${String(index)}`;
      writeOldFile(path.join(downloadsDir, "movies", name, "film.mkv"), 1024);
      items.push(makeCompletedItem({ id: `h-clean-${String(index)}`, name, contentPath: `/dl/movies/${name}` }));
    }
    // Add unmounted/missing items from another category whose realpath resolves to null.
    for (let index = 1; index <= 10; index += 1) {
      items.push(
        makeCompletedItem({
          id: `h-missing-${String(index)}`,
          name: `Missing-${String(index)}`,
          category: "other-app",
          contentPath: `/dl/movies/DoesNotExist-${String(index)}`,
        }),
      );
    }

    let listDownloadsCalls = 0;
    const countedDownloads: typeof downloads = {
      ...downloads,
      listDownloads: (...args) => {
        listDownloadsCalls += 1;
        return downloads.listDownloads(...args);
      },
    };

    const adapterFor = (): DownloadClient => stubAdapter(items);
    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    expect(initial.entries).toHaveLength(5);

    const outcome = await deleteUnusedDownloads(
      { db: testDb.db, library, downloads: countedDownloads, activeModules: ["movies"], adapterFor, now: () => NOW_MS },
      initial.entries.map((e) => ({ key: e.key, reason: e.reason, usedFileCount: e.usedFileCount })),
    );
    expect(outcome.deleted).toHaveLength(5);
    // Only the initial scanUnusedDownloads calls listDownloads; the per-item re-check loop queries active queue rows directly.
    expect(listDownloadsCalls).toBe(1);
  });
});
