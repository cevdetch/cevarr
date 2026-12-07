import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";

const PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA foreign_keys = ON",
  "PRAGMA busy_timeout = 5000",
  "PRAGMA synchronous = NORMAL",
] as const;

export function openDatabase(filename: string): Database {
  const db = new Database(filename, { create: true });

  try {
    for (const pragma of PRAGMAS) {
      db.run(pragma);
    }

    if (filename !== ":memory:") {
      chmodSync(filename, 0o600);
    }

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
