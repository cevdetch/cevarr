import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClientItem, DownloadClient } from "../../src/core/downloads/client";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import {
  deleteUnusedDownloads,
  encodeDeleteSnapshot,
  parseDeleteSnapshot,
  removeTreeWithoutFollowingSymlinks,
} from "../../src/core/downloads/unused-actions";
import { listUnusedDownloads } from "../../src/core/downloads/unused-downloads";
import { keepUnusedEntry, listKeptUnused, unkeepUnusedEntry } from "../../src/core/downloads/unused-kept";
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

function stubAdapter(
  items: readonly ClientItem[],
  onRemove?: (id: string, deleteFiles: boolean) => Promise<void> | void,
): DownloadClient {
  return {
    login: async () => {
      await Promise.resolve();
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
      await onRemove?.(id, deleteFiles);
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

    // Symlink inside a leftover folder points outside -> target stays intact!
    const leftover = path.join(downloadsDir, "movies", "LeftoverWithLink");
    writeOldFile(path.join(leftover, "unused.mkv"));
    symlinkSync(outsideDir, path.join(leftover, "escape-dir"));
    symlinkSync(secretFile, path.join(leftover, "escape-file"));

    const protectedContainers = new Set([downloadsDir, path.join(downloadsDir, "movies"), moviesLib]);
    await removeTreeWithoutFollowingSymlinks({
      baseRoot: downloadsDir,
      targetPath: leftover,
      libraryRoots: [moviesLib],
      protectedContainers,
    });
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(secretFile)).toBe(true);
    expect(existsSync(outsideNested)).toBe(true);

    // Refuses protected category folder, baseRoot, outside paths, and top-level symlinks
    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: path.join(downloadsDir, "movies"),
        libraryRoots: [moviesLib],
        protectedContainers,
      }),
    ).rejects.toThrow("protected");
    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: outsideDir,
        libraryRoots: [moviesLib],
        protectedContainers,
      }),
    ).rejects.toThrow("outside");

    const linkTarget = path.join(downloadsDir, "movies", "TopLevelLink");
    symlinkSync(outsideDir, linkTarget);
    await expect(
      removeTreeWithoutFollowingSymlinks({
        baseRoot: downloadsDir,
        targetPath: linkTarget,
        libraryRoots: [moviesLib],
        protectedContainers,
      }),
    ).rejects.toThrow("symbolic link");
    expect(existsSync(outsideNested)).toBe(true);
  });

  test("Rule 5 across await: an entry imported while an earlier entry in the batch is deleting survives", async () => {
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
    writeOldFile(f1, 2048);
    writeOldFile(f2, 2048);

    const items: ClientItem[] = [
      {
        id: "h1",
        name: "First",
        state: "completed",
        error: "",
        progress: 1,
        numSeeders: 0,
        numPeers: 0,
        savePath: "/dl/movies",
        contentPath: "/dl/movies/First",
        category: "movies",
        finishedSeeding: false,
        completedAt: OLD_MS,
      },
      {
        id: "h2",
        name: "Second",
        state: "completed",
        error: "",
        progress: 1,
        numSeeders: 0,
        numPeers: 0,
        savePath: "/dl/movies",
        contentPath: "/dl/movies/Second",
        category: "movies",
        finishedSeeding: false,
        completedAt: OLD_MS,
      },
    ];

    const removedHashes: string[] = [];
    const adapterFor = (): DownloadClient =>
      stubAdapter(items, (id) => {
        removedHashes.push(id);
        if (id === "h1") {
          // While h1 is being removed, h2 gets hardlinked into the library!
          const libPath = path.join(moviesLib, "Second", "second.mkv");
          mkdirSync(path.dirname(libPath), { recursive: true });
          linkSync(f2, libPath);
          addMovieWithFile(testDb.db, { title: "Second", providerId: "99", filePath: libPath, size: 2048 });
        }
      });

    const initial = await listUnusedDownloads({
      db: testDb.db,
      library,
      downloads,
      activeModules: ["movies"],
      adapterFor,
      now: () => NOW_MS,
    });
    expect(initial.entries).toHaveLength(2);

    const outcome = await deleteUnusedDownloads(
      {
        db: testDb.db,
        library,
        downloads,
        activeModules: ["movies"],
        adapterFor,
        now: () => NOW_MS,
      },
      initial.entries.map((entry) => ({
        key: entry.key,
        reason: entry.reason,
        usedFileCount: entry.usedFileCount,
      })),
    );
    expect(outcome.diskAbsent).toBe(false);
    expect(outcome.deleted).toHaveLength(1);
    expect(outcome.stayed).toHaveLength(1);
    expect(removedHashes).toEqual(["h1"]);
    expect(outcome.stayed[0]?.name).toBe("Second");
    expect(client.id).toBeGreaterThan(0);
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

    // Hardlinked partly-used leftover folder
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

    // Symlink-from-library partly-used leftover folder (deleting it would dangle the library symlink -> inPlaceUsed!)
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
    expect(listKeptUnused(testDb.db)).toHaveLength(1);
    const removed = unkeepUnusedEntry(testDb.db, "leftover:/dl/a");
    expect(removed?.name).toBe("Folder A");
    expect(listKeptUnused(testDb.db)).toHaveLength(0);
    expect(unkeepUnusedEntry(testDb.db, "leftover:/dl/a")).toBeNull();
  });
});
