import { afterEach, describe, expect, test } from "bun:test";
import { runMigrations } from "../../src/core/migrations";
import { loadCoreMigrations } from "../fixtures/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { createSeenReleases } from "../../src/core/seen-releases";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

describe("seen releases", () => {
  test("marks and detects seen releases per indexer", () => {
    const database = createTestDatabase("cevarr-seen-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const seen = createSeenReleases(database.db);

    database.db
      .prepare(
        `INSERT INTO indexers (id, name, url, api_key, enabled, priority, media_scope, rate_limit_ms, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        1,
        "Indexer 1",
        "http://1",
        null,
        1,
        1,
        "tv",
        0,
        0,
        new Date().toISOString(),
        new Date().toISOString(),
      );
    database.db
      .prepare(
        `INSERT INTO indexers (id, name, url, api_key, enabled, priority, media_scope, rate_limit_ms, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        2,
        "Indexer 2",
        "http://2",
        null,
        1,
        1,
        "tv",
        0,
        0,
        new Date().toISOString(),
        new Date().toISOString(),
      );

    expect(seen.has(1, "guid-a")).toBe(false);
    seen.mark(1, "guid-a");
    expect(seen.has(1, "guid-a")).toBe(true);

    // Same guid on a different indexer is not seen.
    expect(seen.has(2, "guid-a")).toBe(false);

    seen.markMany(1, ["guid-b", "guid-c"]);
    expect(seen.has(1, "guid-b")).toBe(true);
    expect(seen.has(1, "guid-c")).toBe(true);
    expect(seen.has(1, "guid-d")).toBe(false);
  });

  test("cleanup removes old entries", () => {
    const database = createTestDatabase("cevarr-seen-cleanup-");
    databases.push(database);
    runMigrations(database.db, loadCoreMigrations());
    const seen = createSeenReleases(database.db);

    database.db
      .prepare(
        `INSERT INTO indexers (id, name, url, api_key, enabled, priority, media_scope, rate_limit_ms, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        1,
        "Indexer 1",
        "http://1",
        null,
        1,
        1,
        "tv",
        0,
        0,
        new Date().toISOString(),
        new Date().toISOString(),
      );

    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();

    database.db
      .prepare(`INSERT INTO seen_releases (indexer_id, guid, first_seen_at) VALUES (?, ?, ?)`)
      .run(1, "old-guid", old);
    database.db
      .prepare(`INSERT INTO seen_releases (indexer_id, guid, first_seen_at) VALUES (?, ?, ?)`)
      .run(1, "new-guid", now);

    const removed = seen.cleanup(30);
    expect(removed).toBe(1);
    expect(seen.has(1, "old-guid")).toBe(false);
    expect(seen.has(1, "new-guid")).toBe(true);
  });
});
