import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { importedFileIndex, isInPlaceFile, rememberImportedFiles } from "../../src/core/downloads/imported-files";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

describe("importedFileIndex and isInPlaceFile", () => {
  test("matches exact paths, directories, and single-link inodes while ignoring hardlinks and siblings", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "cevarr-imported-idx-"));
    cleanups.push(() => {
      rmSync(folder, { recursive: true, force: true });
    });
    const database = createTestDatabase("cevarr-imported-db-");
    cleanups.push(database.close);
    runMigrations(database.db, loadCoreMigrations());

    const seedDir = path.join(folder, "seed");
    const siblingDir = path.join(folder, "seed2");
    const aliasDir = path.join(folder, "alias");
    const libraryDir = path.join(folder, "library");
    mkdirSync(seedDir);
    mkdirSync(siblingDir);
    mkdirSync(libraryDir);
    symlinkSync(seedDir, aliasDir);

    const directFile = path.join(seedDir, "movie.mkv");
    const siblingFile = path.join(siblingDir, "movie.mkv");
    const singleFile = path.join(seedDir, "single.flac");
    const linkedSource = path.join(folder, "linked-src.flac");
    const linkedLibrary = path.join(libraryDir, "linked.flac");
    const missingFile = path.join(folder, "gone.mkv");
    writeFileSync(directFile, "movie");
    writeFileSync(siblingFile, "sibling");
    writeFileSync(singleFile, "single");
    writeFileSync(linkedSource, "linked");
    linkSync(linkedSource, linkedLibrary);

    const clientId = Number(
      database.db
        .query(
          "INSERT INTO download_clients (name, type, base_url, created_at, updated_at) VALUES ('qbt', 'qbittorrent', 'http://localhost', '', '')",
        )
        .run().lastInsertRowid,
    );
    const dlId = Number(
      database.db
        .query(
          "INSERT INTO downloads (download_client_id, release_title, client_id, grabbed_at, updated_at) VALUES (?, 'Pack', 'h1', '', '')",
        )
        .run(clientId).lastInsertRowid,
    );
    const extraPaths = Array.from({ length: 1000 }, (_, i) => path.join(folder, `history-${String(i)}.mkv`));
    rememberImportedFiles(database.db, dlId, [seedDir, singleFile, linkedSource, missingFile, ...extraPaths]);

    const index = importedFileIndex(database.db);
    expect(isInPlaceFile(index, directFile)).toBe(true);
    expect(isInPlaceFile(index, path.join(aliasDir, "single.flac"))).toBe(true);
    expect(isInPlaceFile(index, siblingFile)).toBe(false);
    expect(isInPlaceFile(index, linkedLibrary)).toBe(false);
    expect(isInPlaceFile(index, missingFile)).toBe(true);
    expect(isInPlaceFile(index, path.join(libraryDir, "other.mkv"))).toBe(false);
    expect(isInPlaceFile({ paths: new Set(), inodes: new Set() }, directFile)).toBe(false);
  });
});
