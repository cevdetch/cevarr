import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { libraryFor } from "../../src/core/libraries";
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

    // The migrations seed one profile for movies, one for TV, one for anime, four for music and two for books.
    const profiles = repository.listQualityProfiles();
    expect(profiles.length).toBe(10);

    const byMedia = repository.listQualityProfilesByMediaType("tv");
    expect(byMedia.length).toBe(2);
    expect(repository.listQualityProfilesByMediaType("movies").length).toBe(1);
    const anime = repository.listQualityProfilesByMediaType("anime");
    expect(anime).toHaveLength(1);
    expect(anime[0]).toMatchObject(libraryFor("anime").defaultQualityProfile);
    const music = repository.listQualityProfilesByMediaType("music");
    expect(music.map((profile) => profile.name)).toEqual(["Hi-Res", "Lossless", "Lossless, MP3 meanwhile", "MP3"]);
    expect(music[2]).toMatchObject(libraryFor("music").defaultQualityProfile);

    const found = repository.findQualityProfile(created.id);
    expect(found?.name).toBe("TV Standard");

    const updated = repository.updateQualityProfile(created.id, {
      name: "TV Standard Updated",
    });
    expect(updated?.name).toBe("TV Standard Updated");

    expect(repository.deleteQualityProfile(created.id)).not.toBeNull();
    expect(repository.findQualityProfile(created.id)).toBeNull();
  });

  test("round-trips per-quality delay minutes on create and update", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);

    const created = repository.createQualityProfile({
      name: "Delayed",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
        { resolution: "720p", source: "WEB-DL" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30, 1440],
    });
    expect(created.qualityDelays).toEqual([0, 30, 1440]);

    const found = repository.findQualityProfile(created.id);
    expect(found?.qualityDelays).toEqual([0, 30, 1440]);

    const updated = repository.updateQualityProfile(created.id, {
      qualityDelays: [10, 20],
    });
    // A shorter-than-ladder array is padded with zeros to the ladder length.
    expect(updated?.qualityDelays).toEqual([10, 20, 0]);

    // Profiles created without delays get a zero per rung.
    const plain = repository.createQualityProfile({
      name: "Plain",
      mediaType: "tv",
      qualities: [{ resolution: "1080p", source: "WEB-DL" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    expect(repository.findQualityProfile(plain.id)?.qualityDelays).toEqual([0]);
  });

  test("delete returns null for a missing profile", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);
    expect(repository.deleteQualityProfile(999)).toBeNull();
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

  test("pruneBlocklistOlderThan removes entries older than the threshold and returns the count", () => {
    const db = freshDb();
    const repository = createReleasesRepository(db);

    repository.addToBlocklist({
      itemId: null,
      releaseTitle: "Old.Title",
      indexerId: null,
      reason: "Failed",
    });
    repository.addToBlocklist({
      itemId: null,
      releaseTitle: "Recent.Title",
      indexerId: null,
      reason: "Failed",
    });
    // Backdate the old entry past the 30-day threshold.
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE blocklist SET created_at = ? WHERE release_title = ?").run(old, "Old.Title");

    expect(repository.pruneBlocklistOlderThan(30)).toBe(1);
    expect(repository.listBlocklist().map((entry) => entry.release_title)).toEqual(["Recent.Title"]);
    // Idempotent: a second prune at the same threshold removes nothing.
    expect(repository.pruneBlocklistOlderThan(30)).toBe(0);
  });
});
