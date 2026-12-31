import { describe, expect, test } from "bun:test";
import { createLogger, createSettingsService, runMigrations } from "../../src/core";
import { excludeDeletedItem } from "../../src/core/lists/exclusions";
import { parseListSource, parseTmdbListRef } from "../../src/core/lists/parse";
import { previewImportList } from "../../src/core/lists/preview";
import { createImportListRepository } from "../../src/core/lists/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { MAX_LIST_ITEMS, MAX_LIST_PAGES } from "../../src/core/metadata/tmdb-lists";
import { APP_SETTINGS } from "../../src/core/settings";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function fakeFetch(handler: (input: string | URL | Request) => Promise<Response>): typeof globalThis.fetch {
  return Object.assign(handler, {
    preconnect: (): void => {
      // Unused in offline unit tests.
    },
  });
}

describe("TMDB list and collection URL parsing", () => {
  test("accepts positive IDs and matching themoviedb.org HTTPS URLs", () => {
    expect(parseListSource("tmdb_list")).toBe("tmdb_list");
    expect(parseListSource("tmdb_collection")).toBe("tmdb_collection");
    expect(parseListSource("trakt")).toBeNull();

    expect(parseTmdbListRef("tmdb_list", "12345")).toBe("12345");
    expect(parseTmdbListRef("tmdb_list", "https://www.themoviedb.org/list/8210123-best-sci-fi")).toBe("8210123");
    expect(parseTmdbListRef("tmdb_list", "https://www.themoviedb.org/list/12345-pel%C3%ADculas")).toBe("12345");
    expect(parseTmdbListRef("tmdb_list", "https://themoviedb.org/list/42/")).toBe("42");
    expect(parseTmdbListRef("tmdb_collection", "https://www.themoviedb.org/collection/10-star-wars-collection")).toBe(
      "10",
    );
  });

  test("rejects wrong source paths, non-https URLs, credentials, and bad IDs", () => {
    for (const bad of [
      "",
      "0",
      "-5",
      "abc",
      "http://www.themoviedb.org/list/12",
      "https://evil.example/list/12",
      "https://user:pass@www.themoviedb.org/list/12",
      "https://www.themoviedb.org/collection/12",
      "https://www.themoviedb.org/movie/12",
    ]) {
      expect(parseTmdbListRef("tmdb_list", bad)).toBeNull();
    }
    expect(parseTmdbListRef("tmdb_collection", "https://www.themoviedb.org/list/12")).toBeNull();
  });
});

describe("TMDB live list and collection reader", () => {
  test("paginates, deduplicates, bypasses metadata_cache, and reads collections", async () => {
    const database = createTestDatabase("cevarr-tmdb-lists-");
    try {
      runMigrations(database.db, loadCoreMigrations());
      const settings = createSettingsService(database.db, APP_SETTINGS);
      settings.set("metadata.tmdbApiKey", "test-key");
      const calls: string[] = [];
      let round = 0;
      const client = createTmdbClient({
        db: database.db,
        settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
        fetch: fakeFetch(async (input) => {
          const url = requestUrl(input);
          calls.push(url);
          if (url.includes("/list/99")) {
            if (url.includes("page=1")) {
              round += 1;
              return Response.json({
                id: 99,
                name: "Mixed Picks",
                total_pages: 2,
                items: [
                  { id: 101, media_type: "movie", title: "Dune", release_date: "2021-10-22", poster_path: "/d.jpg" },
                  { id: 101, media_type: "movie", title: "Dune", release_date: "2021-10-22", poster_path: "/d.jpg" },
                ],
              });
            }
            return Response.json({
              id: 99,
              name: "Mixed Picks",
              total_pages: 2,
              items: [
                {
                  id: 202,
                  media_type: "tv",
                  name: round === 1 ? "Severance" : "Andor",
                  first_air_date: "2022-02-18",
                  poster_path: null,
                },
              ],
            });
          }
          return Response.json({
            id: 10,
            name: "Star Wars Collection",
            parts: [{ id: 11, title: "Star Wars", release_date: "1977-05-25", poster_path: "/sw.jpg" }],
          });
        }),
      });

      const first = await client.getList?.("99");
      const second = await client.getList?.("99");
      expect(first).toEqual({
        id: "99",
        name: "Mixed Picks",
        truncated: false,
        entries: [
          { id: "101", type: "movie", title: "Dune", year: 2021, posterPath: "/d.jpg" },
          { id: "202", type: "series", title: "Severance", year: 2022, posterPath: null },
        ],
      });
      // Live read bypasses 30-day metadata_cache, so round 2 fetches fresh data.
      expect(second?.entries[1]?.title).toBe("Andor");
      expect(calls).toHaveLength(4);
      expect(database.db.query("SELECT * FROM metadata_cache").all()).toEqual([]);

      const collection = await client.getCollection?.("10");
      expect(collection).toEqual({
        id: "10",
        name: "Star Wars Collection",
        truncated: false,
        entries: [{ id: "11", type: "movie", title: "Star Wars", year: 1977, posterPath: "/sw.jpg" }],
      });
    } finally {
      database.close();
    }
  });

  test("caps huge lists at MAX_LIST_PAGES and MAX_LIST_ITEMS with truncated=true", async () => {
    const database = createTestDatabase("cevarr-tmdb-cap-");
    try {
      runMigrations(database.db, loadCoreMigrations());
      const settings = createSettingsService(database.db, APP_SETTINGS);
      settings.set("metadata.tmdbApiKey", "test-key");
      let pageCalls = 0;
      const client = createTmdbClient({
        db: database.db,
        settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
        fetch: fakeFetch(async () => {
          pageCalls += 1;
          const items = Array.from({ length: 40 }, (_, index) => ({
            id: pageCalls * 100 + index + 1,
            media_type: "movie",
            title: `Movie ${String(pageCalls)}-${String(index)}`,
            release_date: "2020-01-01",
          }));
          return Response.json({ id: 7, name: "Huge", total_pages: 50, items });
        }),
      });

      const result = await client.getList?.("7");
      expect(result?.truncated).toBe(true);
      expect(result?.entries.length).toBeLessThanOrEqual(MAX_LIST_ITEMS);
      expect(pageCalls).toBeLessThanOrEqual(MAX_LIST_PAGES);
    } finally {
      database.close();
    }
  });

  test("classifies add, in_library, elsewhere, and wrong_type without adding items", async () => {
    const database = createTestDatabase("cevarr-list-preview-");
    try {
      runMigrations(database.db, loadCoreMigrations());
      const settings = createSettingsService(database.db, APP_SETTINGS);
      settings.set("metadata.tmdbApiKey", "test-key");
      database.db.run(
        "INSERT INTO items (module, type, title, provider, provider_id, created_at, updated_at) VALUES ('tv', 'series', 'Already Here', 'tmdb', '500', '', '')",
      );
      database.db.run(
        "INSERT INTO items (module, type, title, provider, provider_id, created_at, updated_at) VALUES ('anime', 'series', 'In Anime', 'tmdb', '600', '', '')",
      );
      excludeDeletedItem(database.db, { provider: "tmdb", providerId: "800", type: "series", title: "Deleted Show" });
      const repo = createImportListRepository(database.db);
      const saved = repo.create({
        name: "My Series",
        source: "tmdb_list",
        externalId: "55",
        module: "tv",
        rootFolderId: null,
        qualityProfileId: null,
        monitored: true,
        enabled: false,
      });
      const client = createTmdbClient({
        db: database.db,
        settings,
        logger: createLogger({ level: "error", sink: discardLogLine }),
        fetch: fakeFetch(async () =>
          Response.json({
            id: 55,
            name: "Series List",
            total_pages: 1,
            items: [
              { id: 400, media_type: "tv", name: "Brand New", first_air_date: "2024-01-01" },
              { id: 500, media_type: "tv", name: "Already Here", first_air_date: "2023-01-01" },
              { id: 600, media_type: "tv", name: "In Anime", first_air_date: "2022-01-01" },
              { id: 700, media_type: "movie", title: "Wrong Kind", release_date: "2021-01-01" },
              { id: 800, media_type: "tv", name: "Deleted Show", first_air_date: "2020-01-01" },
            ],
          }),
        ),
      });

      const outcome = await previewImportList({ db: database.db, settings, metadata: client, list: saved });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.preview.counts).toEqual({ add: 1, inLibrary: 1, elsewhere: 1, wrongType: 1, excluded: 1 });
        expect(outcome.preview.entries.map((entry) => entry.state)).toEqual([
          "add",
          "in_library",
          "elsewhere",
          "wrong_type",
          "excluded",
        ]);
      }
      expect(repo.findById(saved.id)?.previewedIds).toEqual(["400"]);
      // Damaged preview JSON must clear previewedAt as well so UI and daily sync agree.
      database.db.run("UPDATE import_lists SET previewed_ids_json = '{broken' WHERE id = ?", [saved.id]);
      const damaged = repo.findById(saved.id);
      expect(damaged?.previewedIds).toBeNull();
      expect(damaged?.previewedAt).toBeNull();
      // Step 1 adds nothing.
      expect(database.db.query("SELECT id FROM items").all()).toHaveLength(2);
    } finally {
      database.close();
    }
  });
});
