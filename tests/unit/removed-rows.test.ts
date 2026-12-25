import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { runMigrations } from "../../src/core/migrations";
import { removeRows, restoreRows } from "../../src/core/removed-rows";
import type { RemovedRows } from "../../src/core/removed-rows";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const SERIES = 1;
const MOVIE = 2;

/** A series and a movie with a row in every table that can hold one of theirs. */
function library(): Database {
  const { db } = createTestDatabase("cevarr-removed-rows-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  db.run(`
    INSERT INTO root_folders (id, module, path, created_at) VALUES (1, 'tv', '/tv', 't');
    INSERT INTO download_clients (id, name, type, base_url, created_at, updated_at)
      VALUES (1, 'client', 'qbittorrent', 'http://client', 't', 't');
    INSERT INTO items (id, module, type, title, provider, provider_id, root_folder_id, quality_profile_id, created_at, updated_at)
      VALUES (1, 'tv', 'series', 'Show', 'tmdb', 's', 1, 1, 't', 't'),
             (2, 'movies', 'movie', 'Film', 'tmdb', 'm', NULL, 2, 't', 't');
    INSERT INTO series (item_id, tvdb_id) VALUES (1, 7);
    INSERT INTO movies (item_id, runtime) VALUES (2, 90);
    INSERT INTO seasons (id, series_id, season_number) VALUES (1, 1, 1);
    INSERT INTO episodes (id, series_id, season_id, episode_number) VALUES (1, 1, 1, 1), (2, 1, 1, 2);
    INSERT INTO downloads (id, item_id, episode_id, download_client_id, release_title, client_id, grabbed_at, updated_at)
      VALUES (1, 1, 1, 1, 'Show.S01E01', 'a', 't', 't'), (2, 2, NULL, 1, 'Film', 'b', 't', 't');
    INSERT INTO history (id, item_id, episode_id, event_type, created_at)
      VALUES (1, 1, 1, 'grab', 't'), (2, 2, NULL, 'grab', 't');
    INSERT INTO blocklist (item_id, release_title, created_at) VALUES (1, 'Bad', 't');
    INSERT INTO media_files (id, item_id, path, relative_path, source_download_id, imported_at)
      VALUES (1, 1, '/tv/1', '1', 1, 't'), (2, 2, '/film', 'film', 2, 't');
    INSERT INTO episode_files (media_file_id, episode_id) VALUES (1, 1);
    INSERT INTO scan_sessions (id, root_folder, module, created_at) VALUES (1, '/tv', 'tv', 't');
    INSERT INTO scan_results (session_id, file_path, relative_path, item_id, created_at)
      VALUES (1, '/tv/1', '1', 1, 't');
    INSERT INTO subtitle_files (media_file_id, video_path, path, language, variant, provider, provider_file_id, release_name, match, sha256, created_at)
      VALUES (1, '/tv/1', '/tv/1.srt', 'en', 'normal', 'p', '1', 'r', 'hash', 'x', 't');
    INSERT INTO subtitle_searches (media_file_id, language, variant) VALUES (1, 'de', 'normal');
    INSERT INTO subtitle_exclusions (item_id) VALUES (1);
    INSERT INTO subtitle_history (item_id, media_file_id, event, language, variant, release_name, provider_file_id, created_at)
      VALUES (1, 1, 'saved', 'en', 'normal', 'r', '1', 't');
  `);
  return db;
}

function contents(db: Database): Record<string, unknown[]> {
  const names = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .all();
  return Object.fromEntries(
    names.map(({ name }) => [
      name,
      db
        .query(`SELECT * FROM "${name}"`)
        .all()
        .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    ]),
  );
}

function remove(db: Database, table: string, id: number): RemovedRows {
  const removed = removeRows(db, table, id);
  if (removed === null) {
    throw new Error(`no ${table} ${String(id)}`);
  }
  return removed;
}

function count(db: Database, table: string): number {
  return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
}

describe("removed rows", () => {
  test.each([SERIES, MOVIE])("item %d comes back exactly as it was", (id) => {
    const db = library();
    const before = contents(db);
    const removed = remove(db, "items", id);
    expect(contents(db)).not.toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(restoreRows(db, removed)).toEqual({ id });
    expect(contents(db)).toEqual(before);
  });

  test("a removal leaves other items, scans and subtitle files", () => {
    const db = library();
    remove(db, "items", SERIES);
    expect(db.query("SELECT id FROM items").all()).toEqual([{ id: MOVIE }]);
    expect(db.query("SELECT id FROM downloads").all()).toEqual([{ id: 2 }]);
    expect(db.query("SELECT item_id FROM scan_results").all()).toEqual([{ item_id: null }]);
    expect(db.query("SELECT media_file_id FROM subtitle_files").all()).toEqual([
      { media_file_id: null },
    ]);
    expect(count(db, "episodes") + count(db, "subtitle_history")).toBe(0);
  });

  test("nothing is removed for an unknown id", () => {
    expect(removeRows(library(), "items", 99)).toBeNull();
  });

  test("ids that went to newer rows are replaced, and references follow", () => {
    const db = library();
    db.run("DELETE FROM subtitle_exclusions");
    remove(db, "items", MOVIE);
    const removed = remove(db, "items", SERIES);
    db.run(`
      INSERT INTO items (id, module, type, title, provider, provider_id, created_at, updated_at)
        VALUES (1, 'movies', 'movie', 'New', 'tmdb', 'n', 't', 't');
      INSERT INTO media_files (id, item_id, path, relative_path, imported_at)
        VALUES (1, 1, '/new', 'new', 't');
    `);
    const result = restoreRows(db, removed);
    expect(result).toEqual({ id: 2 });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .query(
          `SELECT i.title, f.path, e.episode_number AS episode, d.release_title AS release
           FROM episode_files x JOIN episodes e ON e.id = x.episode_id
           JOIN media_files f ON f.id = x.media_file_id JOIN items i ON i.id = f.item_id
           JOIN downloads d ON d.id = f.source_download_id AND d.item_id = i.id`,
        )
        .all(),
    ).toEqual([{ title: "Show", path: "/tv/1", episode: 1, release: "Show.S01E01" }]);
    expect(db.query("SELECT item_id FROM scan_results").all()).toEqual([{ item_id: 2 }]);
  });

  test("is refused whole when the item was added again", () => {
    const db = library();
    const removed = remove(db, "items", SERIES);
    db.run(`INSERT INTO items (id, module, type, title, provider, provider_id, created_at, updated_at)
            VALUES (9, 'tv', 'series', 'Show', 'tmdb', 's', 't', 't')`);
    const before = contents(db);
    expect(restoreRows(db, removed)).toEqual({ refused: "taken" });
    expect(contents(db)).toEqual(before);
  });

  test("comes back without what was removed meanwhile", () => {
    const db = library();
    const removed = remove(db, "items", SERIES);
    remove(db, "items", MOVIE);
    db.run("DELETE FROM root_folders; DELETE FROM download_clients");
    expect(restoreRows(db, removed)).toEqual({ id: SERIES });
    expect(db.query("SELECT root_folder_id FROM items").all()).toEqual([{ root_folder_id: null }]);
    expect(db.query("SELECT source_download_id FROM media_files").all()).toEqual([
      { source_download_id: null },
    ]);
    expect(count(db, "downloads")).toBe(0);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("does not take a newer row for the one it referred to", () => {
    const db = library();
    const removed = remove(db, "items", SERIES);
    remove(db, "quality_profiles", 1);
    db.run(`INSERT INTO quality_profiles (id, name, media_type, cutoff, created_at)
            VALUES (1, 'Other', 'tv', 0, 'later')`);
    expect(restoreRows(db, removed)).toEqual({ id: SERIES });
    expect(db.query("SELECT quality_profile_id AS id FROM items WHERE id = 1").all()).toEqual([
      { id: null },
    ]);
  });

  test("a quality profile comes back with its scores and items", () => {
    const db = library();
    db.run("INSERT INTO quality_profile_formats (profile_id, format_id, score) VALUES (1, 1, 50)");
    const before = contents(db);
    const removed = remove(db, "quality_profiles", 1);
    expect(db.query("SELECT quality_profile_id AS id FROM items ORDER BY items.id").all()).toEqual([
      { id: null },
      { id: 2 },
    ]);
    expect(restoreRows(db, removed)).toEqual({ id: 1 });
    expect(contents(db)).toEqual(before);
  });
});
