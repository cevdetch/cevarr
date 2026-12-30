import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createLibraryRepository, runMigrations } from "../../src/core";
import type { Release } from "../../src/core";
import { findNextRelease } from "../../src/core/downloads/retry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import { createMusicRepository } from "../../src/core/music/repository";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { releaseGroup, seedAlbum } from "../fixtures/music";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function openDb(): Database {
  const { db } = createTestDatabase("cevarr-music-grabs-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

function release(title: string, seeders = 10): Release {
  return {
    title,
    size: 1000,
    seeders,
    leechers: 0,
    peers: seeders,
    infohash: null,
    guid: null,
    indexer: "Indexer",
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${title}`,
  };
}

function addFile(db: Database, itemId: number, quality: string): void {
  db.query(
    "INSERT INTO media_files (item_id, path, relative_path, quality, imported_at) VALUES (?, ?, 'a', ?, '')",
  ).run(itemId, `/music/${String(itemId)}`, quality);
}

describe("grabbing albums", () => {
  test("each wanted album gets its own release from one feed", () => {
    const db = openDb();
    const violator = seedAlbum(db, "Violator");
    const ultra = seedAlbum(db, "Ultra", { releaseDate: "1997-04-14" });
    const { grabs } = testGrabDecision(db).plan("music", [
      release("Depeche Mode - Violator (1990) [FLAC]"),
      release("Depeche Mode - Violator (Live) (1990) [FLAC]", 900),
      release("Depeche Mode - Ultra (1997) FLAC"),
      release("Another Band - Ultra (1997) FLAC"),
      release("The Movie 1990 1080p BluRay"),
    ]);
    expect(grabs.map((grab) => [grab.target.itemId, grab.release.title])).toEqual([
      [violator, "Depeche Mode - Violator (1990) [FLAC]"],
      [ultra, "Depeche Mode - Ultra (1997) FLAC"],
    ]);
  });

  test("a year that no edition has comes last, whatever its seeders", () => {
    const db = openDb();
    const itemId = seedAlbum(db, "Violator");
    createMusicRepository(db).saveEditionYears(itemId, [1990, 2006]);
    const { grabs } = testGrabDecision(db).plan("music", [
      release("Depeche Mode - Violator (2012) FLAC", 900),
      release("Depeche Mode - Violator (2006) FLAC", 5),
    ]);
    expect(grabs[0]?.release.title).toBe("Depeche Mode - Violator (2006) FLAC");
    expect(grabs[0]?.fallbacks).toHaveLength(1);
  });

  test("an MP3 waits a day, then is replaced once by a FLAC", () => {
    const db = openDb();
    const itemId = seedAlbum(db, "Violator");
    const decision = testGrabDecision(db);
    const mp3 = release("Depeche Mode - Violator (1990) [MP3 320]");
    const flac = release("Depeche Mode - Violator (1990) [FLAC]");

    expect(decision.plan("music", [mp3])).toMatchObject({
      grabs: [],
      held: [{ delayMinutes: 1440 }],
    });
    addFile(db, itemId, "MP3 320");
    expect(decision.plan("music", [mp3]).grabs).toEqual([]);
    expect(decision.plan("music", [flac]).grabs[0]?.target.upgradeFrom).toBe(2);
    db.run("UPDATE media_files SET quality = 'FLAC 16bit'");
    expect(decision.wantedTargets(itemId)).toEqual([]);
  });

  test("an album that is not out yet is not wanted", () => {
    const db = openDb();
    const announced = seedAlbum(db, "Announced", { releaseDate: "2999-05" });
    const out = seedAlbum(db, "Violator");
    const decision = testGrabDecision(db);
    expect(decision.wantedTargets(announced)).toEqual([]);
    expect(decision.wantedTargets(out)).toHaveLength(1);
  });

  test("manual search says why a release is not the album", () => {
    const db = openDb();
    const itemId = seedAlbum(db, "Violator");
    const ranked = testGrabDecision(db).rank(itemId, [
      release("Depeche Mode - Discography (1981-2017) FLAC", 900),
      release("Depeche Mode - Violator (1990) FLAC"),
    ]);
    expect(ranked.map((entry) => entry.accepted)).toEqual([true, false]);
    expect(ranked[1]?.reason).not.toBeNull();
  });

  test("a failed download is replaced by another release of the album", async () => {
    const db = openDb();
    const itemId = seedAlbum(db, "Violator");
    createMusicRepository(db).saveCatalogue(1, [releaseGroup("x", "Violator Singles")]);
    const item = createLibraryRepository(db).findItemById(itemId);
    if (item === null) {
      throw new Error("no item");
    }
    const queries: string[] = [];
    const indexers: Partial<IndexerRegistry> = {
      enabled: () => [],
      // eslint-disable-next-line eslint/require-await -- stands in for a request
      search: async ({ query, mediaType }) => {
        queries.push(`${mediaType}: ${query}`);
        return [
          release("Depeche Mode - Violator (1990) FLAC failed"),
          release("Depeche Mode - Violator Singles FLAC"),
          release("Depeche Mode - Violator [FLAC]"),
        ];
      },
    };
    const next = await findNextRelease({
      indexers: indexers as IndexerRegistry,
      grabDecision: testGrabDecision(db),
      item,
      currentTitle: "Depeche Mode - Violator (1990) FLAC failed",
      versionId: null,
      excludeTitles: new Set(),
    });
    expect(queries).toEqual(["music: Depeche Mode Violator"]);
    expect(next?.title).toBe("Depeche Mode - Violator [FLAC]");
  });
});
