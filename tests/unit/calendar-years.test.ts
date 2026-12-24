import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createLogger, createSettingsService, runMigrations } from "../../src/core";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const zone = process.env["TZ"];

beforeEach(() => {
  process.env["TZ"] = "America/New_York";
});

afterEach(() => {
  process.env["TZ"] = zone ?? "UTC";
});

describe("the year of a calendar date", () => {
  test("is not moved by a time zone west of UTC", async () => {
    const { db } = createTestDatabase("cevarr-calendar-years-");
    runMigrations(db, loadCoreMigrations());
    const settings = createSettingsService(db, [
      { key: "metadata.tmdbApiKey", default: "key", secret: true },
    ]);
    const fake = Object.assign(
      async () => Response.json({ results: [{ id: 1, release_date: "2026-01-01" }] }),
      { preconnect: fetch.preconnect },
    );
    const metadata = createTmdbClient({
      db,
      settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
      fetch: fake,
    });

    const [movie] = await metadata.searchMovies("new year");

    expect(movie?.year).toBe(2026);
    db.close();
  });
});
