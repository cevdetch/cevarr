import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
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
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== null;
}

function migrationCount(db: Database): number {
  const row = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schema_migrations").get();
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

    expect(migrations.map((migration) => `${migration.scope}:${migration.version}:${migration.name}`)).toEqual([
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
      "core:17:library_qualities",
      "core:18:music",
      "core:19:original_language",
      "core:20:search_outcomes",
      "core:21:replace_better",
      "core:22:episodes_by_hand",
      "core:23:books",
      "core:24:book_quality_profiles",
      "core:25:book_work_titles",
      "core:26:drop_opensubtitles_key",
      "core:27:size_limits",
      "core:28:anime_quality_profile",
      "core:29:group_and_dual_audio_preferences",
      "core:30:large_scans",
      "core:31:scan_match_credit",
      "core:32:stalled_downloads",
      "core:33:imported_from",
      "core:34:indexer_protocol",
      "core:35:download_client_types",
      "core:36:user_roles",
      "core:37:disabled_accounts",
      "core:38:requests",
      "core:39:request_decisions",
      "core:40:member_notifications",
      "core:41:jellyfin_members",
      "core:42:item_versions",
      "core:43:version_choice",
      "core:44:request_pictures",
      "core:45:recycled",
      "core:46:format_refusals",
      "core:47:items_unique_with_type",
      "core:48:unmonitor_off_season_episodes",
      "core:49:web_push_devices",
      "core:50:import_lists",
      "core:51:blocklist_hash_and_replacement_requests",
      "core:52:list_exclusions",
      "core:53:import_lists_trakt",
      "core:54:problem_reports",
      "core:55:kept_unused_downloads",
      "core:56:notification_report_event",
      "core:57:recycled_batch_group",
      "core:58:kept_watched_titles",
    ]);

    const firstRun = runMigrations(db, migrations);
    const secondRun = runMigrations(db, migrations);

    expect(firstRun).toHaveLength(58);
    expect(secondRun).toHaveLength(0);
    expect(migrationCount(db)).toBe(58);
    expect(tableExists(db, "settings")).toBe(true);
    expect(tableExists(db, "quality_profiles")).toBe(true);
    expect(tableExists(db, "blocklist")).toBe(true);
    expect(tableExists(db, "download_clients")).toBe(true);
    expect(tableExists(db, "downloads")).toBe(true);
    expect(tableExists(db, "history")).toBe(true);
    expect(tableExists(db, "web_push_devices")).toBe(true);
    expect(tableExists(db, "import_lists")).toBe(true);
    expect(tableExists(db, "replacement_requests")).toBe(true);
    expect(tableExists(db, "list_exclusions")).toBe(true);
    expect(tableExists(db, "list_additions")).toBe(true);
    expect(tableExists(db, "kept_unused_downloads")).toBe(true);
    expect(tableExists(db, "daily_search_usage")).toBe(true);
  });

  test("adds search outcomes to a database that has items", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter((migration) => migration.version < 20),
    );
    db.run(
      "INSERT INTO items (id, module, type, title, provider, provider_id, created_at, updated_at) VALUES (9, 'movies', 'movie', 'A', 'tmdb', '1', '', '')",
    );

    runMigrations(db, migrations);
    db.run(
      "INSERT INTO search_outcomes (item_id, searched_at, source, found, rejected) VALUES (9, '', 'search', 0, 0)",
    );

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.run("DELETE FROM items WHERE id = 9");
    expect(db.query("SELECT * FROM search_outcomes").all()).toEqual([]);
  });

  test("deletes a saved OpenSubtitles key and keeps the account", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter((migration) => migration.version < 26),
    );
    db.run("DELETE FROM settings");
    db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES ('subtitles.openSubtitles.apiKey', 'a', ''), ('subtitles.openSubtitles.username', 'b', '')",
    );

    runMigrations(db, migrations);

    expect(db.query("SELECT key FROM settings").all()).toEqual([{ key: "subtitles.openSubtitles.username" }]);
  });

  test("keeps profiles, their scores and the items that use them for other libraries", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter((migration) => migration.version < 17),
    );
    db.run("INSERT OR REPLACE INTO quality_profile_formats (profile_id, format_id, score) VALUES (1, 1, 55)");
    db.run(
      "INSERT INTO items (id, module, type, title, provider, provider_id, quality_profile_id, created_at, updated_at) VALUES (9, 'movies', 'movie', 'A', 'tmdb', '1', 1, '', '')",
    );
    const read = (sql: string): unknown => db.query(sql).all();
    const queries = [
      "SELECT * FROM quality_profiles WHERE media_type IN ('movies', 'tv') ORDER BY id",
      "SELECT * FROM quality_profile_formats",
      "SELECT id, quality_profile_id FROM items",
    ];
    const before = queries.map((sql) => read(sql));

    runMigrations(db, migrations);

    expect(queries.map((sql) => read(sql))).toMatchObject(before);
    expect(read("PRAGMA foreign_key_check")).toEqual([]);
    expect(() => db.run("UPDATE items SET quality_profile_id = 999")).toThrow();
  });

  test("a download client keeps its downloads when more types are allowed", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter(({ version }) => version < 35),
    );
    db.run(
      "INSERT INTO download_clients (id, name, type, base_url, created_at, updated_at) VALUES (7, 'Mine', 'qbittorrent', 'http://q', '', '')",
    );
    db.run(
      "INSERT INTO downloads (download_client_id, release_title, client_id, grabbed_at, updated_at) VALUES (7, 'Film', 'abc', '', '')",
    );

    runMigrations(db, migrations);

    expect(db.query("SELECT id, name, type, base_url FROM download_clients").all()).toEqual([
      { id: 7, name: "Mine", type: "qbittorrent", base_url: "http://q" },
    ]);
    expect(db.query("SELECT download_client_id FROM downloads").all()).toEqual([{ download_client_id: 7 }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.run(
      "INSERT INTO download_clients (name, type, base_url, created_at, updated_at) VALUES ('N', 'sabnzbd', '', '', '')",
    );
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

    expect(() => runMigrations(db, [migration, { ...migration, name: "again" }])).toThrow(/duplicate/iu);
    expect(migrationCount(db)).toBe(0);
  });

  test("fails closed when called inside an open transaction", () => {
    const { db } = tempDatabase();

    expect(() => {
      db.transaction(() => {
        runMigrations(db, loadCoreMigrations());
      })();
    }).toThrow(/open transaction/iu);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
  });

  test("rolls back the batch and restores foreign keys when foreign_key_check fails", () => {
    const { db } = tempDatabase();
    const parent = {
      scope: "core",
      version: 1,
      name: "parent",
      sql: "CREATE TABLE parents (id INTEGER PRIMARY KEY); CREATE TABLE children (parent_id INTEGER REFERENCES parents(id));",
    };
    runMigrations(db, [parent]);
    const broken = {
      scope: "core",
      version: 2,
      name: "broken_fk",
      sql: "CREATE TABLE kept (id INTEGER); INSERT INTO children (parent_id) VALUES (999);",
    };

    expect(() => runMigrations(db, [parent, broken])).toThrow(/foreign key check/iu);
    expect(pragmaValue(db, "foreign_keys")).toBe(1);
    expect(tableExists(db, "kept")).toBe(false);
    expect(db.query("SELECT * FROM children").all()).toEqual([]);
    expect(migrationCount(db)).toBe(1);
  });

  test("migration 0048 turns off episodes in unmonitored seasons without changing monitored seasons", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter(({ version }) => version < 48),
    );
    db.run(
      "INSERT INTO items (id, module, type, title, provider, provider_id, created_at, updated_at) VALUES (1, 'tv', 'series', 'Show', 'tmdb', '1', '', '')",
    );
    db.run("INSERT INTO series (item_id) VALUES (1)");
    db.run("INSERT INTO seasons (id, series_id, season_number, monitored) VALUES (10, 1, 1, 0)");
    db.run("INSERT INTO seasons (id, series_id, season_number, monitored) VALUES (20, 1, 2, 1)");
    db.run(
      "INSERT INTO episodes (id, series_id, season_id, episode_number, monitored) VALUES (101, 1, 10, 1, 1), (201, 1, 20, 1, 1), (202, 1, 20, 2, 0)",
    );

    runMigrations(db, migrations);

    expect(db.query("SELECT id, monitored FROM episodes ORDER BY id").all()).toEqual([
      { id: 101, monitored: 0 },
      { id: 201, monitored: 1 },
      { id: 202, monitored: 0 },
    ]);
  });

  test("migration 0056 enables report notifications on saved channels that already receive requests", () => {
    const { db } = tempDatabase();
    const migrations = loadCoreMigrations();
    runMigrations(
      db,
      migrations.filter(({ version }) => version < 56),
    );
    db.run(
      `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES
        ('notifications.discord.events', 'request,import,failure,health', ''),
        ('notifications.ntfy.events', 'request', ''),
        ('notifications.webhook.events', 'import,health', ''),
        ('notifications.already.events', 'request,report', ''),
        ('notifications.empty.events', '', '')`,
    );

    runMigrations(db, migrations);

    expect(
      db
        .query<{ key: string; value: string }, []>(
          "SELECT key, value FROM settings WHERE key LIKE 'notifications.%.events' ORDER BY key",
        )
        .all(),
    ).toEqual([
      { key: "notifications.already.events", value: "request,report" },
      { key: "notifications.discord.events", value: "request,import,failure,health,report" },
      { key: "notifications.empty.events", value: "" },
      { key: "notifications.ntfy.events", value: "request,report" },
      { key: "notifications.webhook.events", value: "import,health" },
    ]);
  });
});
