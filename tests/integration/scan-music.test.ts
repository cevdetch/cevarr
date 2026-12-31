import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { MusicBrainzError } from "../../src/core/metadata/musicbrainz";
import type { ReleaseGroup } from "../../src/core/metadata/musicbrainz";
import { createMusicRepository } from "../../src/core/music/repository";
import { flac } from "../fixtures/audio";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { ARTIST_ID, edition, fakeMusicBrainz, releaseGroup, track } from "../fixtures/music";
import type { FakeMusicBrainz } from "../fixtures/music";
import { scanInApp } from "../fixtures/scan";
import type { ScanInApp } from "../fixtures/scan";

const apps: LibraryApp[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const TITLES = ["World in My Eyes", "Sweetest Perfection", "Personal Jesus"];
const TRACKS = TITLES.map((title, index) => track(index + 1, title));

/** A track of the edition, 201 seconds long and so on, tagged as given. */
function song(position: number, tags: Readonly<Record<string, string>> = {}): Uint8Array {
  const named = { TITLE: TITLES[position - 1] ?? "", TRACKNUMBER: String(position), ...tags };
  return flac({
    seconds: 200 + position,
    comments: Object.entries(named).map(([name, value]) => `${name}=${value}`),
  });
}

function album(folder: string, tags: Readonly<Record<string, string>>): Record<string, Uint8Array> {
  return Object.fromEntries(TITLES.map((_, index) => [`${folder}/0${String(index + 1)}.flac`, song(index + 1, tags)]));
}

const VIOLATOR = { ALBUM: "Violator", ALBUMARTIST: "Depeche Mode" };

interface Scan extends ScanInApp {
  readonly app: LibraryApp;
  readonly musicbrainz: FakeMusicBrainz;
}

async function boot(
  files: Readonly<Record<string, Uint8Array>>,
  groups: readonly ReleaseGroup[] = [releaseGroup("violator", "Violator")],
): Promise<Scan> {
  const musicbrainz = fakeMusicBrainz({ groups: () => groups, editions: [edition("cd", TRACKS)] });
  const app = await bootLibraryApp({ musicbrainz });
  apps.push(app);
  const scan = scanInApp(app, "music", files);
  roots.push(scan.root);
  return { app, musicbrainz, ...scan };
}

function linked(app: LibraryApp): unknown[] {
  return app.db
    .query(
      `SELECT t.title, m.relative_path, m.quality FROM album_tracks t
       JOIN track_files f ON f.track_id = t.id JOIN media_files m ON m.id = f.media_file_id ORDER BY t.position`,
    )
    .values();
}

describe("a scan for music", () => {
  test("adds an album by its tags and links each track", async () => {
    const { app, musicbrainz, start, settled } = await boot({
      ...album("Depeche Mode/Violator", VIOLATOR),
      "Depeche Mode/Violator/Sample/sample.flac": song(1),
    });
    const session = await start();
    const page = await settled(session);
    expect(page).toContain("Confirm 1 sure match");
    expect(page).toContain("Depeche Mode · 1990");
    expect(page).toContain("https://musicbrainz.org/release-group/violator");

    await app.post(`${session}/confirm-sure`);

    expect(await settled(session)).toContain("1 confirmed");
    const item = app.library.findItemByProvider("musicbrainz", "violator", "album");
    expect(item).toMatchObject({ module: "music", type: "album", monitor: true, year: 1990 });
    expect(app.releases.findItemQualityProfile(item?.id ?? 0)).not.toBeNull();
    expect(linked(app)).toEqual(
      TITLES.map((title, index) => [title, `Depeche Mode/Violator/0${String(index + 1)}.flac`, "FLAC 16bit"]),
    );
    expect(app.db.query("SELECT provider_id, follow FROM artists").values()).toEqual([[ARTIST_ID, "none"]]);

    // The next scan reads no tags and asks nothing.
    musicbrainz.requests.length = 0;
    expect(await settled(await start())).toContain("There is nothing new in this folder.");
    expect(musicbrainz.requests).toEqual([]);
  });

  test("goes by the id in the tags, whatever the names say", async () => {
    const { musicbrainz, start, settled } = await boot(
      album("Unsorted/x", { ALBUM: "Something Else", MUSICBRAINZ_RELEASEGROUPID: "violator" }),
    );
    expect(await settled(await start())).toContain("Confirm 1 sure match");
    expect(musicbrainz.requests).toEqual(["group violator"]);
  });

  test("goes by the folders when there are no tags", async () => {
    const files = Object.fromEntries(
      TITLES.map((title, index) => [
        `Depeche Mode/1990 - Violator/0${String(index + 1)} - ${title}.flac`,
        flac({ seconds: 201 + index }),
      ]),
    );
    const { app, start, settled } = await boot(files);
    const session = await start(false);
    await settled(session);
    await app.post(`${session}/confirm-sure`);
    expect(await settled(session)).toContain("1 confirmed");
    expect(linked(app)).toHaveLength(3);
    expect(app.library.findItemByProvider("musicbrainz", "violator", "album")?.monitor).toBe(false);
  });

  test("asks when an album and a single share the title", async () => {
    const groups = [
      releaseGroup("single", "Violator", { primaryType: "Single" }),
      releaseGroup("violator", "Violator"),
    ];
    const { start, settled } = await boot(album("Violator", VIOLATOR), groups);
    const page = await settled(await start());
    expect(page).not.toContain("sure match");
    expect(page).toContain("1 pending");
  });

  test("a second copy of an album is refused and the first stays", async () => {
    const { app, start, settled } = await boot({ ...album("A", VIOLATOR), ...album("B", VIOLATOR) });
    const session = await start();
    await settled(session);
    await app.post(`${session}/confirm-sure`);
    const page = await settled(session);
    expect(page).toContain("1 pending · 1 confirmed");
    expect(page).toContain("have files already");
    expect(linked(app)).toHaveLength(3);
  });

  test("leaves nothing behind when no file fits", async () => {
    const { app, start, settled } = await boot({
      "Violator/a.flac": flac({ seconds: 2, comments: ["TITLE=Noise", "ALBUM=Violator", "ARTIST=Depeche Mode"] }),
    });
    const session = await start();
    await settled(session);
    await app.post(`${session}/confirm-sure`);
    expect(await settled(session)).toContain("None of these files is a track of this album.");
    expect(app.db.query("SELECT (SELECT COUNT(*) FROM items), (SELECT COUNT(*) FROM artists)").values()).toEqual([
      [0, 0],
    ]);
  });

  test("keeps an artist who was there before when no file fits", async () => {
    const { app, start, settled } = await boot({
      "Violator/a.flac": flac({ seconds: 2, comments: ["TITLE=Noise", "ALBUM=Violator", "ARTIST=Depeche Mode"] }),
    });
    createMusicRepository(app.db).addArtist({
      providerId: ARTIST_ID,
      name: "Depeche Mode",
      sortName: "Depeche Mode",
      disambiguation: "",
      aliases: [],
      follow: "new",
      qualityProfileId: null,
      rootFolderId: null,
    });
    const session = await start();
    await settled(session);
    await app.post(`${session}/confirm-sure`);
    await settled(session);
    expect(app.db.query("SELECT follow, (SELECT COUNT(*) FROM items) FROM artists").values()).toEqual([["new", 0]]);
  });

  test("fills a wanted album without changing it", async () => {
    const { app, start, settled } = await boot(album("Violator", VIOLATOR));
    const session = await start();
    await settled(session);
    await app.post(`${session}/confirm-sure`);
    await settled(session);
    app.db.run("DELETE FROM media_files");
    const again = await start(false);
    expect(await settled(again)).toContain("Confirm 1 sure match");
    await app.post(`${again}/confirm-sure`);
    await settled(again);
    expect(linked(app)).toHaveLength(3);
    expect(app.library.findItemByProvider("musicbrainz", "violator", "album")?.monitor).toBe(true);
  });

  test("says why MusicBrainz gave no answer", async () => {
    const { musicbrainz, start, settled } = await boot(album("Violator", VIOLATOR));
    Object.assign(musicbrainz, {
      searchReleaseGroups: async (): Promise<never> => {
        await Promise.resolve();
        throw new MusicBrainzError(503, "MusicBrainz is busy. Try again in a moment.");
      },
    });
    expect(await settled(await start())).toContain("Some titles were not looked up. MusicBrainz is busy.");
  });

  test("a folder without music says so", async () => {
    const { start, settled } = await boot({});
    expect(await settled(await start())).toContain("There are no audio files in this folder.");
  });
});
