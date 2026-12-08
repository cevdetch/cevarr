import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { defaultMovieProfile, defaultTvProfile } from "../../src/core/releases/quality";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-releases-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

describe("ReleasesRepository", () => {
  test("creates, lists, finds, updates, and deletes quality profiles", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);

    const created = repository.createQualityProfile({
      name: "TV Standard",
      mediaType: "tv",
      qualities: defaultTvProfile().qualities,
      codecPreference: defaultTvProfile().codecPreference,
      hdrPreference: defaultTvProfile().hdrPreference,
      languages: defaultTvProfile().languages,
      cutoff: defaultTvProfile().cutoff,
    });
    expect(created.id).toBeGreaterThan(0);
    expect(created.name).toBe("TV Standard");
    expect(created.mediaType).toBe("tv");
    expect(created.qualities.length).toBeGreaterThan(0);

    // Migration 0005 seeds 2 default profiles plus the created one.
    const profiles = repository.listQualityProfiles();
    expect(profiles.length).toBe(3);

    const byMedia = repository.listQualityProfilesByMediaType("tv");
    expect(byMedia.length).toBe(2);
    expect(repository.listQualityProfilesByMediaType("movies").length).toBe(1);

    const found = repository.findQualityProfile(created.id);
    expect(found?.name).toBe("TV Standard");

    const updated = repository.updateQualityProfile(created.id, {
      name: "TV Standard Updated",
    });
    expect(updated?.name).toBe("TV Standard Updated");

    const deleted = repository.deleteQualityProfile(created.id);
    expect(deleted).toBe(true);
    expect(repository.findQualityProfile(created.id)).toBeNull();
  });

  test("delete returns false for missing profile", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);
    expect(repository.deleteQualityProfile(999)).toBe(false);
  });

  test("tracks blocklist and item quality profile assignment", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);

    repository.createQualityProfile({
      name: "Movie Standard",
      mediaType: "movies",
      qualities: defaultMovieProfile().qualities,
      codecPreference: defaultMovieProfile().codecPreference,
      hdrPreference: defaultMovieProfile().hdrPreference,
      languages: defaultMovieProfile().languages,
      cutoff: defaultMovieProfile().cutoff,
    });

    expect(repository.isBlocklisted("Some.Title")).toBe(false);

    repository.addToBlocklist({
      itemId: null,
      releaseTitle: "Some.Title",
      indexerId: null,
      reason: "Below cutoff",
    });
    expect(repository.isBlocklisted("Some.Title")).toBe(true);
    expect(repository.listBlocklist().length).toBe(1);
  });
});
