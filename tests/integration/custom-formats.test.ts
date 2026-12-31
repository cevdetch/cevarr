import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createLibraryRepository, createReleasesRepository, runMigrations } from "../../src/core";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function boot(): { db: Database; releases: ReturnType<typeof createReleasesRepository> } {
  const { db } = createTestDatabase("cevarr-custom-formats-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return { db, releases: createReleasesRepository(db) };
}

describe("custom formats migration seeds", () => {
  test("seeds the starter formats unattached", () => {
    const { releases } = boot();
    const names = releases.listCustomFormats().map((format) => format.name);
    expect(names).toContain("REMUX");
    expect(names).toContain("PROPER");
    expect(names).toContain("HEVC x265");
    expect(names).toContain("Dolby Vision");
    expect(names).toContain("HDR10+");
    expect(names).toContain("WEB-DL");
  });
});

describe("custom format CRUD", () => {
  test("creates, updates and deletes a format with conditions", () => {
    const { releases } = boot();
    const created = releases.createCustomFormat({
      name: "Scene",
      conditions: [{ field: "releaseGroup", operator: "contains", value: "scene" }],
    });
    expect(created.id).toBeGreaterThan(0);
    expect(releases.findCustomFormat(created.id)?.conditions).toEqual([
      { field: "releaseGroup", operator: "contains", value: "scene" },
    ]);

    const updated = releases.updateCustomFormat(created.id, {
      name: "Scene Proper",
      conditions: [{ field: "proper", operator: "is", value: "true" }],
    });
    expect(updated?.name).toBe("Scene Proper");
    expect(updated?.conditions[0]?.field).toBe("proper");

    expect(releases.deleteCustomFormat(created.id)).not.toBeNull();
    expect(releases.findCustomFormat(created.id)).toBeNull();
    expect(releases.deleteCustomFormat(created.id)).toBeNull();
  });
});

describe("profile format scores", () => {
  test("scores round-trip onto findQualityProfile and findItemQualityProfile", () => {
    const { db, releases } = boot();
    const profile = releases.createQualityProfile({
      name: "Test",
      mediaType: "movies",
      qualities: [{ resolution: "1080p", source: "BluRay" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    const format = releases.createCustomFormat({
      name: "REMUX bonus",
      conditions: [{ field: "source", operator: "is", value: "REMUX" }],
    });

    releases.setProfileFormatScores(profile.id, [{ formatId: format.id, score: 150 }]);
    const found = releases.findQualityProfile(profile.id);
    expect(found?.formatScores).toEqual([
      {
        formatId: format.id,
        name: "REMUX bonus",
        score: 150,
        refuses: false,
        conditions: [{ field: "source", operator: "is", value: "REMUX" }],
      },
    ]);

    const library = createLibraryRepository(db);
    const item = library.upsertItem({
      module: "movies",
      type: "movie",
      title: "The Matrix",
      sortTitle: "The Matrix",
      year: 1999,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "603",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });
    releases.setItemQualityProfile(item.id, profile.id);
    expect(releases.findItemQualityProfile(item.id)?.formatScores[0]?.score).toBe(150);

    // Replacing with zero drops the attachment; deleting the format cleans up.
    releases.setProfileFormatScores(profile.id, [{ formatId: format.id, score: 0 }]);
    expect(releases.findQualityProfile(profile.id)?.formatScores).toEqual([]);

    releases.setProfileFormatScores(profile.id, [{ formatId: format.id, score: 5 }]);
    releases.deleteCustomFormat(format.id);
    expect(releases.findQualityProfile(profile.id)?.formatScores).toEqual([]);
  });
});
