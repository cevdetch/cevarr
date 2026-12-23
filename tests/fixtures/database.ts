import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase } from "../../src/core/db";

/** Folders still there, as many tests close only the database itself. */
const directories = new Set<string>();

export function removeTestDatabases(): void {
  for (const directory of directories) {
    rmSync(directory, { force: true, recursive: true });
  }
  directories.clear();
}

export interface TestDatabase {
  readonly db: Database;
  readonly databasePath: string;
  readonly directory: string;
  readonly close: () => void;
}

export function createTestDatabase(prefix = "cevarr-test-"): TestDatabase {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  directories.add(directory);
  const databasePath = path.join(directory, "cevarr.db");
  const db = openDatabase(databasePath);
  let closed = false;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    db.close();
    rmSync(directory, { force: true, recursive: true });
    directories.delete(directory);
  };

  return { db, databasePath, directory, close };
}
