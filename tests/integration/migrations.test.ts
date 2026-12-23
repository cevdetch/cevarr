import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";

const databases: TestDatabase[] = [];

function tempDatabase(): TestDatabase {
  const database = createTestDatabase("cevarr-db-");
  databases.push(database);
  return database;
}

function pragmaValue(db: Database, name: string): unknown {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get();
  return row === null ? undefined : Object.values(row)[0];
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return row !== null;
}

function migrationCount(db: Database): number {
  const row = db
    .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schema_migrations")
    .get();
  return row?.count ?? -1;
}

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

describe("openDatabase", () => {
  test("opens with WAL, foreign keys, busy timeout, and normal synchronous mode", () => {
    const { db, databasePath } = tempDatabase();

    expect(pragmaValue(db, "journal_mode")).toBe("wal");
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    expect(pragmaValue(db, "busy_timeout")).toBe(5000);
    expect(pragmaValue(db, "synchronous")).toBe(1);
    expect(statSync(databasePath).mode % 0o1000).toBe(0o600);
  });
});

describe("runMigrations", () => {
  test("applies the core migration once and records it", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();

    expect(
      migrations.map((migration) => `${migration.scope}:${migration.version}:${migration.name}`),
    ).toEqual([
      "core:1:init",
      "core:2:users",
      "core:3:metadata_library",
      "core:4:indexers",
      "core:5:quality_profiles",
      "core:6:downloads",
      "core:7:media_files",
      "core:8:jobs",
      "core:9:scan",
      "core:10:blocklist",
      "core:11:custom_formats",
      "core:12:quality_delays",
      "core:13:tvdb_numbering",
      "core:14:download_save_path",
      "core:15:subtitles",
      "core:16:subtitle_sources",
    ]);

    const firstRun = runMigrations(db, migrations);
    const secondRun = runMigrations(db, migrations);

    expect(firstRun).toHaveLength(16);
    expect(secondRun).toHaveLength(0);
    expect(migrationCount(db)).toBe(16);
    expect(tableExists(db, "settings")).toBe(true);
    expect(tableExists(db, "quality_profiles")).toBe(true);
    expect(tableExists(db, "blocklist")).toBe(true);
    expect(tableExists(db, "download_clients")).toBe(true);
    expect(tableExists(db, "downloads")).toBe(true);
    expect(tableExists(db, "history")).toBe(true);
  });

  test("runs core before modules and orders each scope by version", () => {
    const { db } = tempDatabase();

    const applied = runMigrations(db, [
      { scope: "tv", version: 2, name: "tv_two", sql: "CREATE TABLE tv_two (id INTEGER)" },
      {
        scope: "movies",
        version: 1,
        name: "movies_one",
        sql: "CREATE TABLE movies_one (id INTEGER)",
      },
      { scope: "core", version: 2, name: "core_two", sql: "CREATE TABLE core_two (id INTEGER)" },
      { scope: "tv", version: 1, name: "tv_one", sql: "CREATE TABLE tv_one (id INTEGER)" },
      { scope: "core", version: 1, name: "core_one", sql: "CREATE TABLE core_one (id INTEGER)" },
    ]);

    expect(applied.map((migration) => `${migration.scope}:${migration.version}`)).toEqual([
      "core:1",
      "core:2",
      "movies:1",
      "tv:1",
      "tv:2",
    ]);
  });

  test("rolls back a failed migration without recording it", () => {
    const { db } = tempDatabase();

    expect(() =>
      runMigrations(db, [
        {
          scope: "core",
          version: 1,
          name: "broken",
          sql: "CREATE TABLE half_done (id INTEGER); INSERT INTO missing_table VALUES (1);",
        },
      ]),
    ).toThrow();

    expect(migrationCount(db)).toBe(0);
    expect(tableExists(db, "half_done")).toBe(false);
  });

  test("rejects duplicate migration versions in the same scope", () => {
    const { db } = tempDatabase();
    const migration = {
      scope: "core",
      version: 1,
      name: "one",
      sql: "CREATE TABLE one (id INTEGER)",
    };

    expect(() => runMigrations(db, [migration, { ...migration, name: "again" }])).toThrow(
      /duplicate/iu,
    );
    expect(migrationCount(db)).toBe(0);
  });
});
