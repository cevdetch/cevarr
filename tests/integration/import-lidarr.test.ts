import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { MusicBrainzError } from "../../src/core/metadata/musicbrainz";
import { flac } from "../fixtures/audio";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { startLidarr } from "../fixtures/lidarr";
import type { LidarrAlbum, LidarrArtist } from "../fixtures/lidarr";
import { ARTIST_ID, edition, fakeMusicBrainz, releaseGroup, seedAlbum, track } from "../fixtures/music";
import type { FakeMusicBrainz } from "../fixtures/music";
import { importInApp } from "../fixtures/old-app";
import type { FakeOldApp, ImportInApp } from "../fixtures/old-app";
import { scanInApp } from "../fixtures/scan";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line no-await-in-loop -- servers stop before their database closes
    await cleanup();
  }
});

const TITLES = ["World in My Eyes", "Sweetest Perfection", "Personal Jesus"];
/** Files whose names and tags tell nothing. */
const FILES = ["Depeche Mode/Violator/a.flac", "Depeche Mode/Violator/b.flac", "Depeche Mode/Violator/c.flac"];
const CD = edition(
  "cd",
  TITLES.map((title, index) => track(index + 1, title, { lengthMs: null })),
);
/** The same songs in another order. */
const LP = edition(
  "lp",
  TITLES.toReversed().map((title, index) => track(index + 1, title, { lengthMs: null, trackId: `lp-${title}` })),
);

const VIOLATOR: LidarrAlbum = {
  id: "violator",
  title: "Violator",
  files: Object.fromEntries(FILES.map((file, index) => [file, `track-${TITLES[index] ?? ""}`])),
};
const WANTED: LidarrAlbum = { id: "ultra", title: "Ultra" };
const DEPECHE_MODE: LidarrArtist = { id: ARTIST_ID, name: "Depeche Mode", albums: [VIOLATOR] };

interface Started extends ImportInApp {
  readonly app: LibraryApp;
  readonly lidarr: FakeOldApp;
  readonly musicbrainz: FakeMusicBrainz;
}

async function start(artists: readonly LidarrArtist[], files: readonly string[] = FILES): Promise<Started> {
  const musicbrainz = fakeMusicBrainz({
    groups: () => [releaseGroup("violator", "Violator"), releaseGroup("ultra", "Ultra")],
    editions: [CD, LP],
  });
  const app = await bootLibraryApp({ musicbrainz, modules: ["music"] });
  const lidarr = startLidarr(artists);
  const { root } = scanInApp(app, "music", Object.fromEntries(files.map((file) => [file, flac({ seconds: 5 })])));
  cleanups.push(app.close, lidarr.stop, () => {
    rmSync(root, { recursive: true, force: true });
  });
  return { app, lidarr, musicbrainz, ...importInApp(app, "lidarr", lidarr) };
}

function linked({ db }: LibraryApp): unknown[] {
  return db
    .query(
      `SELECT t.title, m.relative_path FROM album_tracks t
       JOIN track_files f ON f.track_id = t.id JOIN media_files m ON m.id = f.media_file_id ORDER BY m.path`,
    )
    .values();
}

function albumsIn({ db }: LibraryApp): unknown[] {
  return db.query("SELECT provider_id, monitor FROM items ORDER BY provider_id").values();
}

function artistsIn({ db }: LibraryApp): unknown[] {
  return db.query("SELECT provider_id, follow FROM artists").values();
}

describe("an album of Lidarr", () => {
  test("comes in with the files of its tracks, its artist and its profile", async () => {
    const { app, lidarr, preview, run } = await start([DEPECHE_MODE]);
    const html = await preview();
    expect(html).toContain("Depeche Mode · 1990 · Monitored");
    expect(html).toContain("It takes FLAC 24bit, FLAC 16bit.");
    expect(html).toContain("Import 1 title");

    expect(await run()).toContain("Added");
    expect(albumsIn(app)).toEqual([["violator", 1]]);
    expect(artistsIn(app)).toEqual([[ARTIST_ID, "new"]]);
    expect(linked(app)).toEqual(TITLES.map((title, index) => [title, FILES[index]]));
    expect(app.db.query("SELECT DISTINCT quality, release_group FROM media_files").values()).toEqual([
      ["FLAC 16bit", "GROUP"],
    ]);
    const item = app.library.findItemByProvider("musicbrainz", "violator", "album");
    const profile = app.releases.findItemQualityProfile(item?.id ?? 0);
    expect(profile?.qualities.some(({ resolution }) => resolution === "FLAC")).toBe(true);
    expect(item?.rootFolderId).not.toBeNull();
    expect(lidarr.changes).toEqual([]);
  });

  test("keeps the release Lidarr has chosen", async () => {
    const files = Object.fromEntries(FILES.map((file, index) => [file, `lp-${TITLES[index] ?? ""}`]));
    const { app, preview, run } = await start([{ ...DEPECHE_MODE, albums: [{ ...VIOLATOR, release: "lp", files }] }]);
    await preview();
    await run();
    expect(app.db.query("SELECT edition_id FROM albums").values()).toEqual([["lp"]]);
    expect(linked(app)).toEqual(TITLES.map((title, index) => [title, FILES[index]]));
  });

  test("is compared anew when MusicBrainz has lost that release", async () => {
    const { app, musicbrainz, preview, run } = await start([
      { ...DEPECHE_MODE, albums: [{ ...VIOLATOR, release: "lost" }] },
    ]);
    const { getEdition } = musicbrainz;
    Object.assign(musicbrainz, {
      getEdition: async (id: string): ReturnType<typeof getEdition> => {
        if (id === "lost") {
          throw new MusicBrainzError(404, "Not found.");
        }
        const found = await getEdition(id);
        return found;
      },
    });
    await preview();
    await run();
    expect(linked(app)).toHaveLength(3);
  });

  test("comes without files when it is only wanted, and not at all when it is neither", async () => {
    const { app, preview, run } = await start([
      { ...DEPECHE_MODE, albums: [WANTED, { id: "violator", title: "Violator", monitored: false }] },
    ]);
    const html = await preview();
    expect(html).toContain("Add, no file");
    expect(html).not.toContain("Violator");
    await run();
    expect(albumsIn(app)).toEqual([["ultra", 1]]);
    expect(app.db.query("SELECT COUNT(*) FROM album_tracks").values()).toEqual([[3]]);
  });

  test("is not monitored when its artist is not", async () => {
    const { app, preview, run } = await start([{ ...DEPECHE_MODE, monitored: false, albums: [VIOLATOR, WANTED] }]);
    await preview();
    await run();
    expect(albumsIn(app)).toEqual([["violator", 0]]);
    expect(artistsIn(app)).toEqual([[ARTIST_ID, "none"]]);
  });

  test("is left out when a file is not there", async () => {
    const { preview } = await start([DEPECHE_MODE], FILES.slice(1));
    expect(await preview()).toContain("Its file is not at");
  });

  test("leaves nothing behind when MusicBrainz does not have it any more", async () => {
    const { app, musicbrainz, preview, run } = await start([
      { ...DEPECHE_MODE, newItems: "none", albums: [{ ...VIOLATOR, id: "gone" }] },
    ]);
    Object.assign(musicbrainz, {
      getReleaseGroup: async (): Promise<never> => {
        await Promise.resolve();
        throw new MusicBrainzError(404, "Not found.");
      },
    });
    await preview();
    expect(await run()).toContain("MusicBrainz does not have it any more.");
    expect([albumsIn(app), artistsIn(app)]).toEqual([[], []]);
  });
});

describe("what Cevarr has already", () => {
  test("gets the files it lacks and keeps its settings", async () => {
    const { app, preview, run } = await start([{ ...DEPECHE_MODE, albums: [{ ...VIOLATOR, monitored: false }] }]);
    const id = seedAlbum(app.db, "Violator");
    app.db.run("UPDATE items SET provider_id = 'violator'");
    expect(await preview()).toContain("Add file");
    await run();
    expect(linked(app)).toHaveLength(3);
    expect(albumsIn(app)).toEqual([["violator", 1]]);
    expect(artistsIn(app)).toEqual([[ARTIST_ID, "none"]]);
    expect(app.library.findItemById(id)?.monitor).toBe(true);
  });

  test("is not added again", async () => {
    const { app, musicbrainz, preview, run } = await start([DEPECHE_MODE]);
    await preview();
    await run();
    await app.post("/import/clear");
    musicbrainz.requests.length = 0;
    const html = await preview();
    expect(html).toContain("There already");
    expect(html).not.toContain("Import 1 title");
    expect(musicbrainz.requests).toEqual([]);
  });

  test("is found under the new id when MusicBrainz has merged two albums", async () => {
    const { app, musicbrainz, preview, run } = await start([{ ...DEPECHE_MODE, albums: [{ ...VIOLATOR, id: "old" }] }]);
    seedAlbum(app.db, "Violator");
    app.db.run("UPDATE items SET provider_id = 'violator'");
    const { getReleaseGroup } = musicbrainz;
    Object.assign(musicbrainz, {
      getReleaseGroup: async (): ReturnType<typeof getReleaseGroup> => {
        const group = await getReleaseGroup("violator");
        return group;
      },
    });
    await preview();
    await run();
    expect(albumsIn(app)).toEqual([["violator", 1]]);
    expect(linked(app)).toHaveLength(3);
  });
});

describe("an artist without an album to take", () => {
  test("comes in when new albums are followed", async () => {
    const { app, preview, run } = await start([{ ...DEPECHE_MODE, albums: [] }]);
    expect(await preview()).toContain("Artist · New albums are followed");
    expect(await run()).toContain("Added");
    expect(artistsIn(app)).toEqual([[ARTIST_ID, "new"]]);
    await app.post("/import/clear");
    expect(await preview()).toContain("There already");
  });

  test("is left out otherwise", async () => {
    const { app, preview } = await start([{ ...DEPECHE_MODE, newItems: "none", albums: [] }]);
    expect(await preview()).toContain("None of its albums is monitored or has a file.");
    expect(artistsIn(app)).toEqual([]);
  });
});
