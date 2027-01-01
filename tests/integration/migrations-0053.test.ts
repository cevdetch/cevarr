import { afterEach, describe, expect, test } from "bun:test";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

describe("migration 0053_import_lists_trakt", () => {
  test("preserves existing import_lists and list_additions rows while allowing Trakt sources", () => {
    const database = createTestDatabase("cevarr-m53-");
    databases.push(database);
    const { db } = database;
    const migrations = loadCoreMigrations();

    runMigrations(
      db,
      migrations.filter((migration) => migration.version < 53),
    );
    db.run(
      `INSERT INTO import_lists
         (id, name, source, external_id, module, monitored, enabled, previewed_ids_json, previewed_at, last_synced_at, created_at, updated_at)
       VALUES
         (7, 'Sci-Fi', 'tmdb_list', '42', 'movies', 1, 1, '["10"]', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
         (8, 'Dune', 'tmdb_collection', '9', 'movies', 0, 0, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO list_additions (id, list_id, provider_id, is_first_run, added_at)
       VALUES
         (1, 7, '10', 1, '2026-01-02T00:00:00.000Z'),
         (2, NULL, '99', 0, '2026-01-03T00:00:00.000Z')`,
    );
    const listsBefore = db.query("SELECT * FROM import_lists ORDER BY id").all();
    const additionsBefore = db.query("SELECT * FROM list_additions ORDER BY id").all();

    runMigrations(db, migrations);

    expect(db.query("SELECT * FROM import_lists ORDER BY id").all()).toEqual(listsBefore);
    expect(db.query("SELECT * FROM list_additions ORDER BY id").all()).toEqual(additionsBefore);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    db.run(
      `INSERT INTO import_lists (name, source, external_id, module, created_at, updated_at)
       VALUES
         ('Trakt Picks', 'trakt_list', 'users/alice/lists/picks', 'movies', '', ''),
         ('Bob Watchlist', 'trakt_watchlist', 'users/bob/watchlist', 'tv', '', '')`,
    );
    expect(() =>
      db.run(
        `INSERT INTO import_lists (name, source, external_id, module, created_at, updated_at)
         VALUES ('Bad', 'bad_source', '1', 'movies', '', '')`,
      ),
    ).toThrow();
  });
});
