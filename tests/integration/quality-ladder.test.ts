import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
  type QualityProfile,
} from "../../src/core";
import { withSettingsRoutes } from "../../src/ui/routes/settings-routes";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

interface Boot {
  readonly profile: (name: string) => QualityProfile;
  readonly open: (id: number) => Promise<string>;
  readonly save: (id: number, fields: Readonly<Record<string, string>>) => Promise<number>;
}

function address(id: number): string {
  return `http://localhost/settings/quality-profiles/${String(id)}`;
}

function boot(): Boot {
  const database = createTestDatabase("cevarr-ladder-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const app = withSettingsRoutes(new Elysia(), {
    db,
    logger: createLogger({ level: "error", sink: discardLogLine }),
    settings: createSettingsService(db, [{ key: "app.name", default: "Cevarr" }]),
  });
  return {
    profile: (name): QualityProfile => {
      const found = createReleasesRepository(db)
        .listQualityProfiles()
        .find((profile) => profile.name === name);
      if (found === undefined) {
        throw new Error(`No profile ${name}`);
      }
      return found;
    },
    open: async (id): Promise<string> => {
      const response = await app.handle(new Request(address(id)));
      return response.text();
    },
    save: async (id, fields): Promise<number> => {
      const body = new URLSearchParams(fields);
      const response = await app.handle(new Request(address(id), { method: "POST", body }));
      return response.status;
    },
  };
}

function names(profile: QualityProfile): string[] {
  return profile.qualities.map((quality) => `${quality.resolution} ${quality.source}`);
}

describe("editing the ladder of a quality profile", () => {
  test("offers the qualities of its own library, the ladder first", async () => {
    const app = boot();
    const music = await app.open(app.profile("MP3").id);
    expect(music).toContain('value="MP3 320"');
    expect(music).toContain('value="Opus 160"');
    expect(music).not.toContain("BluRay");
    const { mediaType, id } = app.profile("Lossless");
    expect(mediaType).toBe("music");
    expect(await app.open(id)).toMatch(/name="quality_0" type="hidden" value="FLAC 16bit"/u);
  });

  test("ranks add, remove and move qualities, and each keeps its delay", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const status = await app.save(id, {
      name: "Mine",
      cutoff: "9",
      quality_0: "FLAC 16bit",
      rank_0: "2",
      qualityDelay_0: "30",
      quality_1: "FLAC 24bit",
      rank_1: "",
      quality_2: "MP3 320",
      rank_2: "2.5",
      qualityDelay_2: "1440",
      quality_3: "AAC 256",
      rank_3: "1",
      quality_4: "Betamax",
      rank_4: "1",
    });
    expect(status).toBe(303);
    const saved = app.profile("Mine");
    expect(names(saved)).toEqual(["AAC 256", "FLAC 16bit", "MP3 320"]);
    expect(saved.qualityDelays).toEqual([0, 30, 1440]);
    // A cutoff below the ladder is its last rung.
    expect(saved.cutoff).toBe(2);
  });

  test("a ladder without qualities is refused, and a form without ranks changes none", async () => {
    const app = boot();
    const before = app.profile("Lossless");
    expect(await app.save(before.id, { name: "x", quality_0: "FLAC 16bit", rank_0: "" })).toBe(400);
    expect(await app.save(before.id, { name: "Lossless", cutoff: "1" })).toBe(303);
    expect(names(app.profile("Lossless"))).toEqual(names(before));
  });
});

describe("editing the audio languages of a quality profile", () => {
  test("are kept in order, once each and only when known", async () => {
    const app = boot();
    const { id, name } = app.profile("Movie Standard");
    await app.save(id, {
      name,
      cutoff: "4",
      audioLanguage_0: "fr",
      audioLanguage_1: "",
      audioLanguage_2: "original",
      audioLanguage_3: "fr",
      audioLanguage_4: "klingon",
    });
    expect(app.profile(name).languages).toEqual(["fr", "original"]);
    expect(await app.open(id)).toMatch(/value="fr" selected/u);

    await app.save(id, { name, cutoff: "4" });
    expect(app.profile(name).languages).toEqual(["fr", "original"]);
    await app.save(id, { name, cutoff: "4", audioLanguage_0: "" });
    expect(app.profile(name).languages).toEqual([]);
  });

  test("are not offered for music", async () => {
    const app = boot();
    expect(await app.open(app.profile("MP3").id)).not.toContain("audioLanguage_");
  });
});
