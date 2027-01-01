import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createVersionsRepository } from "../../src/core/library/versions";
import { runMigrations } from "../../src/core/migrations";
import { createReplacementRequestsRepository } from "../../src/core/releases/replacement-requests";
import { loadCoreMigrations } from "../fixtures/migrations";

test("migration 0051 defaults old blocklist info_hash to '' and cascades deletes on items, episodes and versions", () => {
  const db = new Database(":memory:");
  try {
    db.run("PRAGMA foreign_keys = ON;");
    const all = loadCoreMigrations();
    runMigrations(
      db,
      all.filter((migration) => migration.version <= 50),
    );
    db.run(
      "INSERT INTO blocklist (release_title, reason, created_at) VALUES ('Old.Release.1080p', 'old', '2026-01-01T00:00:00Z')",
    );
    runMigrations(db, all);

    const old = db
      .query<{ info_hash: string }, []>("SELECT info_hash FROM blocklist WHERE release_title = 'Old.Release.1080p'")
      .get();
    expect(old?.info_hash).toBe("");

    const itemId = Number(
      db
        .query(
          "INSERT INTO items (module, type, provider, provider_id, title, monitor, status, created_at, updated_at) VALUES ('tv', 'series', 'tmdb', '1', 'Show', 1, 'wanted', '2026-01-01', '2026-01-01')",
        )
        .run().lastInsertRowid,
    );
    db.query("INSERT INTO series (item_id) VALUES (?)").run(itemId);
    const seasonId = Number(
      db.query("INSERT INTO seasons (series_id, season_number, monitored) VALUES (?, 1, 1)").run(itemId)
        .lastInsertRowid,
    );
    const epId = Number(
      db
        .query("INSERT INTO episodes (series_id, season_id, episode_number, monitored) VALUES (?, ?, 1, 1)")
        .run(itemId, seasonId).lastInsertRowid,
    );
    const versionId = createVersionsRepository(db).add({ itemId, name: "4K", qualityProfileId: null }).id;
    const requests = createReplacementRequestsRepository(db);
    requests.add({ itemId, episodeId: epId });
    requests.add({ itemId, versionId });
    requests.add({ itemId });
    expect(requests.listForItem(itemId)).toHaveLength(3);

    db.query("DELETE FROM episodes WHERE id = ?").run(epId);
    expect(requests.listForItem(itemId)).toHaveLength(2);
    db.query("DELETE FROM item_versions WHERE id = ?").run(versionId);
    expect(requests.listForItem(itemId)).toHaveLength(1);
    db.query("DELETE FROM seasons WHERE id = ?").run(seasonId);
    db.query("DELETE FROM series WHERE item_id = ?").run(itemId);
    db.query("DELETE FROM items WHERE id = ?").run(itemId);
    expect(requests.listForItem(itemId)).toHaveLength(0);
  } finally {
    db.close();
  }
});
