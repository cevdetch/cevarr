import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import path from "node:path";
import { createBackups, migrateSafely } from "../../src/core/backups";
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

function tempDatabase(): TestDatabase {
  const database = createTestDatabase("cevarr-m0047-");
  databases.push(database);
  return database;
}

function pragmaValue(db: Database, name: string): unknown {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get();
  return row === null ? undefined : Object.values(row)[0];
}

function seedParents(db: Database): void {
  db.run("INSERT INTO root_folders (id, module, path, created_at) VALUES (1, 'movies', '/m', '2026-01-01')");
  db.run("INSERT INTO root_folders (id, module, path, created_at) VALUES (2, 'tv', '/t', '2026-01-01')");
  db.run("INSERT INTO root_folders (id, module, path, created_at) VALUES (3, 'anime', '/a', '2026-01-01')");
  db.run(
    "INSERT INTO download_clients (id, name, type, base_url, created_at, updated_at) VALUES (1, 'qB', 'qbittorrent', 'http://q', '2026-01-01', '2026-01-01')",
  );
  db.run(
    "INSERT INTO indexers (id, name, url, created_at, updated_at) VALUES (1, 'Idx', 'http://i', '2026-01-01', '2026-01-01')",
  );
  db.run("INSERT INTO scan_sessions (id, root_folder, module, created_at) VALUES (1, '/m', 'movies', '2026-01-01')");
  db.run(
    "INSERT INTO artists (id, provider, provider_id, name, created_at) VALUES (1, 'musicbrainz', 'a1', 'Artist', '2026-01-01')",
  );
  db.run(
    "INSERT INTO authors (id, provider, provider_id, name, created_at) VALUES (1, 'openlibrary', 'au1', 'Author', '2026-01-01')",
  );
  db.run(
    "INSERT INTO books (id, author_id, provider, provider_id, title, language, created_at) VALUES (1, 1, 'openlibrary', 'b1', 'Book', 'en', '2026-01-01')",
  );
}

function seedItems(db: Database): void {
  const rows = [
    [1, "movies", "movie", "Memento", "tmdb", "77", 1, 2, "en"],
    [2, "tv", "series", "Show", "tmdb", "88", 2, 1, "ja"],
    [3, "anime", "series", "Anime", "tmdb", "99", 3, 1, "ja"],
    [4, "music", "album", "Album", "musicbrainz", "alb1", null, null, null],
    [5, "ebooks", "ebook", "Book", "openlibrary", "b1:epub", null, null, "en"],
    [6, "audiobooks", "audiobook", "Book Audio", "openlibrary", "b1:m4b", null, null, "en"],
  ] as const;
  const insert = db.prepare(
    `INSERT INTO items (
       id, module, type, title, sort_title, year, overview, poster_path,
       provider, provider_id, monitor, root_folder_id, folder_path, status,
       created_at, updated_at, quality_profile_id, original_language
     ) VALUES (?, ?, ?, ?, ?, 2000, 'desc', '/p.jpg', ?, ?, 1, ?, '/f', 'available', '2026-01-01', '2026-01-02', ?, ?)`,
  );
  for (const [id, module, type, title, provider, providerId, rootId, profileId, lang] of rows) {
    insert.run(id, module, type, title, title, provider, providerId, rootId, profileId, lang);
  }
}

function seedDirectAndTransitiveChildren(db: Database): void {
  db.run("INSERT INTO movies (item_id, runtime, release_date) VALUES (1, 113, '2000-10-11')");
  db.run("INSERT INTO series (item_id, network, first_air_date) VALUES (2, 'HBO', '2020-01-01')");
  db.run("INSERT INTO series (item_id, network, first_air_date) VALUES (3, 'AT-X', '2023-09-29')");
  db.run("INSERT INTO seasons (id, series_id, season_number, title) VALUES (1, 2, 1, 'S1')");
  db.run("INSERT INTO episodes (id, series_id, season_id, episode_number, title) VALUES (1, 2, 1, 1, 'E1')");
  db.run("INSERT INTO item_titles (item_id, language, title) VALUES (1, 'en', 'Memento')");
  db.run("INSERT INTO item_versions (id, item_id, name, created_at) VALUES (1, 1, '4K', '2026-01-01')");
  db.run(
    "INSERT INTO search_outcomes (id, item_id, episode_id, searched_at, source, found, rejected) VALUES (1, 2, 1, '2026-01-01', 'search', 1, 0)",
  );
  db.run("INSERT INTO subtitle_exclusions (item_id) VALUES (1)");
  db.run("INSERT INTO subtitle_title_ids (item_id, fetched_at) VALUES (1, '2026-01-01')");
  db.run(
    "INSERT INTO downloads (id, item_id, episode_id, version_id, download_client_id, release_title, client_id, grabbed_at, updated_at) VALUES (1, 1, NULL, 1, 1, 'Memento.4K', 'hash1', '2026-01-01', '2026-01-01')",
  );
  db.run(
    "INSERT INTO history (id, item_id, episode_id, event_type, created_at) VALUES (1, 2, 1, 'grabbed', '2026-01-01')",
  );
  db.run(
    "INSERT INTO blocklist (id, item_id, release_title, indexer_id, created_at) VALUES (1, 1, 'Bad.Release', 1, '2026-01-01')",
  );
  db.run(
    "INSERT INTO media_files (id, item_id, path, relative_path, imported_at, source_download_id, version_id) VALUES (1, 1, '/m/m.mkv', 'm.mkv', '2026-01-01', 1, 1)",
  );
  db.run(
    "INSERT INTO media_files (id, item_id, path, relative_path, imported_at) VALUES (2, 2, '/t/e1.mkv', 'e1.mkv', '2026-01-01')",
  );
  db.run(
    "INSERT INTO media_files (id, item_id, path, relative_path, imported_at) VALUES (3, 4, '/mu/t1.flac', 't1.flac', '2026-01-01')",
  );
  db.run("INSERT INTO episode_files (media_file_id, episode_id) VALUES (2, 1)");
  db.run(
    "INSERT INTO subtitle_history (id, item_id, media_file_id, event, language, variant, release_name, provider_file_id, created_at) VALUES (1, 1, 1, 'saved', 'en', 'standard', 'sub', 'sf1', '2026-01-01')",
  );
  db.run(
    "INSERT INTO subtitle_files (id, media_file_id, video_path, path, language, variant, provider, provider_file_id, release_name, match, sha256, created_at) VALUES (1, 1, '/m/m.mkv', '/m/m.en.srt', 'en', 'standard', 'os', 'sf1', 'sub', 'hash', 'abc', '2026-01-01')",
  );
  db.run("INSERT INTO subtitle_probes (media_file_id, size, mtime_ms) VALUES (1, 100, 1)");
  db.run("INSERT INTO subtitle_searches (media_file_id, language, variant) VALUES (1, 'en', 'standard')");
  db.run("INSERT INTO subtitle_attempts (media_file_id, last_attempt_at) VALUES (1, '2026-01-01')");
  db.run("INSERT INTO albums (item_id, artist_id, artist_credit) VALUES (4, 1, 'Artist')");
  db.run(
    "INSERT INTO album_tracks (id, item_id, disc, position, title, recording_id, track_id) VALUES (1, 4, 1, 1, 'Track', 'r1', 't1')",
  );
  db.run("INSERT INTO track_files (media_file_id, track_id) VALUES (3, 1)");
  db.run("INSERT INTO book_items (item_id, book_id, format) VALUES (5, 1, 'epub')");
  db.run("INSERT INTO book_items (item_id, book_id, format) VALUES (6, 1, 'm4b')");
  db.run(
    "INSERT INTO scan_results (id, session_id, file_path, relative_path, item_id, created_at) VALUES (1, 1, '/m/m.mkv', 'm.mkv', 1, '2026-01-01')",
  );
  db.run("INSERT INTO scan_result_files (id, result_id, file_path, relative_path) VALUES (1, 1, '/m/m.mkv', 'm.mkv')");
  db.run(
    "INSERT INTO recycled (id, module, item_id, title, reason, folder, created_at) VALUES (1, 'movies', 1, 'Memento', 'replaced', '/rec/1', '2026-01-01')",
  );
  db.run(
    "INSERT INTO recycled_files (id, recycled_id, path, recycled_path, size) VALUES (1, 1, '/m/old.mkv', '/rec/1/old.mkv', 100)",
  );
}

function seedFilledPre0047(db: Database): void {
  seedParents(db);
  seedItems(db);
  seedDirectAndTransitiveChildren(db);
}

function snapshotAllTables(db: Database): Record<string, readonly Record<string, unknown>[]> {
  const names = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('schema_migrations') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  return Object.fromEntries(
    names.map(({ name }) => [name, db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all()]),
  );
}

function fkChildSqls(db: Database): readonly { readonly name: string; readonly sql: string }[] {
  return db
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES items%' ORDER BY name",
    )
    .all();
}

describe("migration 0047 items_unique_with_type", () => {
  test.each([0, 1])("preserves every module table and child FK under legacy_alter_table = %i", (legacy) => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations().filter(({ version }) => version <= 47);
    runMigrations(
      db,
      migrations.filter(({ version }) => version < 47),
    );
    seedFilledPre0047(db);
    db.run(`PRAGMA legacy_alter_table = ${String(legacy)}`);

    const beforeRows = snapshotAllTables(db);
    const beforeColumns = db.query("PRAGMA table_info(items)").all();
    const beforeChildSql = fkChildSqls(db);
    expect(beforeChildSql).toHaveLength(16);

    runMigrations(db, migrations);

    expect(snapshotAllTables(db)).toEqual(beforeRows);
    expect(db.query("PRAGMA table_info(items)").all()).toEqual(beforeColumns);
    expect(fkChildSqls(db)).toEqual(beforeChildSql);
    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map(({ name }) => name),
    ).toEqual(["idx_items_module_type", "idx_items_provider", "idx_items_quality_profile_id", "idx_items_status"]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(pragmaValue(db, "integrity_check")).toBe("ok");
    expect(pragmaValue(db, "foreign_keys")).toBe(1);

    // Same (provider, provider_id) works across types, still rejected for the same type.
    db.run(
      "INSERT INTO items (module, type, title, provider, provider_id, created_at, updated_at) VALUES ('tv', 'series', 'Memento Series', 'tmdb', '77', '', '')",
    );
    expect(() =>
      db.run(
        "INSERT INTO items (module, type, title, provider, provider_id, created_at, updated_at) VALUES ('movies', 'movie', 'Memento Copy', 'tmdb', '77', '', '')",
      ),
    ).toThrow(/UNIQUE/iu);
  });

  test("preserves rows through migrateSafely and rolls back when a later migration fails", () => {
    const { db, directory } = tempDatabase();
    const migrations = loadCoreMigrations().filter(({ version }) => version <= 47);
    runMigrations(
      db,
      migrations.filter(({ version }) => version < 47),
    );
    seedFilledPre0047(db);
    const backups = createBackups({
      db,
      config: { dataDir: directory, configPath: path.join(directory, "cevarr.config.json") },
    });
    const before = snapshotAllTables(db);
    const broken = { scope: "core", version: 48, name: "broken", sql: "CREATE nonsense" };

    expect(() => migrateSafely(db, [...migrations, broken], backups)).toThrow();
    expect(snapshotAllTables(db)).toEqual(before);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    expect(db.query("SELECT 1 FROM schema_migrations WHERE version = 47").all()).toEqual([]);

    const { applied, backup } = migrateSafely(db, migrations, backups);
    expect(applied.map(({ version }) => version)).toEqual([47]);
    expect(backup).not.toBeNull();
    expect(snapshotAllTables(db)).toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
  });
});
