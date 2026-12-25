/* eslint-disable import/max-dependencies -- the test wires the services under test */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createDownloadRepository,
  createImportPipeline,
  createLibraryRepository,
  createMediaFilesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { ImportPipeline } from "../../src/core";
import { createAlbumImporter, ImportWaitsError } from "../../src/core/import/audio/album";
import { readAudio } from "../../src/core/import/audio/read";
import { loadAlbum } from "../../src/core/music/editions";
import { createMusicRepository } from "../../src/core/music/repository";
import type { MusicRepository } from "../../src/core/music/repository";
import type { EditionDetails, Track } from "../../src/core/metadata/musicbrainz";
import { flac, mp3 } from "../fixtures/audio";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { edition, fakeMusicBrainz, releaseGroup, seedAlbum, track } from "../fixtures/music";
import type { FakeMusicBrainz } from "../fixtures/music";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const seconds = { lengthMs: 60_000 };
const standard = edition("standard", [
  track(1, "World in My Eyes", seconds),
  track(2, "Halo", seconds),
]);
const deluxe = edition("deluxe", [...standard.tracks, track(3, "Dangerous", seconds)], {
  date: "2006",
  disambiguation: "deluxe",
});

interface Setup {
  readonly pipeline: ImportPipeline;
  readonly music: MusicRepository;
  readonly musicbrainz: FakeMusicBrainz;
  readonly itemId: number;
  readonly library: string;
  readonly folder: string;
  readonly put: (name: string, data: Uint8Array) => string;
  readonly download: (title: string) => number;
  readonly refresh: () => Promise<void>;
  readonly files: () => readonly {
    readonly relativePath: string;
    readonly quality: string | null;
  }[];
  readonly history: () => readonly Record<string, unknown>[];
}

async function setup(editions: readonly EditionDetails[] = [standard, deluxe]): Promise<Setup> {
  const database = createTestDatabase("cevarr-music-import-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const libraryFolder = path.join(directory, "library");
  const folder = path.join(directory, "download");
  mkdirSync(libraryFolder);
  mkdirSync(folder);
  const cover = path.join(directory, "art.png");
  writeFileSync(cover, "picture");
  const library = createLibraryRepository(db);
  const root = library.addRootFolder("music", libraryFolder);
  const downloads = createDownloadRepository(db);
  const client = downloads.createDownloadClient({
    name: "client",
    type: "qbittorrent",
    baseUrl: "http://localhost",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const itemId = seedAlbum(db, "Violator", { rootFolderId: root.id });
  const music = createMusicRepository(db);
  const musicbrainz = fakeMusicBrainz({
    groups: () => [releaseGroup("group-Violator", "Violator")],
    editions,
  });
  await loadAlbum({ library, music, musicbrainz }, itemId);
  musicbrainz.requests.length = 0;
  const settings = createSettingsService(db, [
    { key: "imports.mode", default: "hardlink" },
    // Written for videos; albums must not follow it.
    { key: "imports.template", default: "{{title}}.{{ext}}" },
  ]);
  const pipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    albums: createAlbumImporter({
      library,
      music,
      musicbrainz,
      coverArt: { coverFor: async () => cover },
    }),
  });
  let count = 0;
  return {
    pipeline,
    music,
    musicbrainz,
    itemId,
    library: libraryFolder,
    folder,
    put: (name, data): string => {
      const file = path.join(folder, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
      return file;
    },
    download: (releaseTitle): number => {
      count += 1;
      return downloads.createDownload({
        itemId,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        releaseTitle,
        clientId: `hash${String(count)}`,
        category: "music",
        status: "completed",
        size: 1,
        savePath: folder,
      }).id;
    },
    refresh: async (): Promise<void> => {
      await loadAlbum({ library, music, musicbrainz }, itemId);
    },
    files: () => createMediaFilesRepository(db).findMediaFilesByItem(itemId),
    history: () => downloads.listHistory({ itemId }).map((entry) => entry.data),
  };
}

function tagged(entry: Track, album = "Violator"): Uint8Array {
  return flac({
    seconds: 60,
    comments: [
      `ALBUM=${album}`,
      "ALBUMARTIST=Depeche Mode",
      "ARTIST=Depeche Mode",
      `TITLE=${entry.title}`,
      `TRACKNUMBER=${String(entry.position)}`,
    ],
  });
}

function linksOf(file: string): number {
  return statSync(file).nlink;
}

const FOLDER = "Depeche Mode/Violator (1990)";

describe("importing an album", () => {
  test("files with right tags are linked, named and given to their tracks", async () => {
    const app = await setup();
    const sources = standard.tracks.map((entry) => app.put(`${entry.title}.flac`, tagged(entry)));
    await app.pipeline.importDownload(app.download("Violator FLAC"), { sourcePath: app.folder });

    expect(app.files()).toMatchObject([
      { relativePath: `${FOLDER}/01 - World in My Eyes.flac`, quality: "FLAC 16bit" },
      { relativePath: `${FOLDER}/02 - Halo.flac`, quality: "FLAC 16bit" },
    ]);
    expect(sources.map((file) => linksOf(file))).toEqual([2, 2]);
    expect(app.music.listTracks(app.itemId).every((row) => row.mediaFileId !== null)).toBe(true);
    expect(readdirSync(path.join(app.library, FOLDER))).toContain("cover.png");
    expect(app.musicbrainz.requests).toEqual([]);
  });

  test("wrong tags are corrected in a copy, the download stays as it is", async () => {
    const app = await setup();
    const sources = standard.tracks.map((entry) =>
      app.put(`${String(entry.position)}.flac`, tagged(entry, "Violator [Promo]")),
    );
    const before = await Promise.all(sources.map(async (file) => Bun.file(file).bytes()));
    await app.pipeline.importDownload(app.download("Violator FLAC"), { sourcePath: app.folder });

    const after = await Promise.all(sources.map(async (file) => Bun.file(file).bytes()));
    expect(after).toEqual(before);
    expect(sources.map((file) => linksOf(file))).toEqual([1, 1]);
    const placed = await readAudio(path.join(app.library, FOLDER, "02 - Halo.flac"));
    expect(placed.tags).toMatchObject({
      album: "Violator",
      title: "Halo",
      track: 2,
      trackTotal: 2,
      releaseId: "standard",
    });
    expect(app.history().map((data) => data.correctedCount)).toEqual([2]);
  });

  test("files that fit another edition move the album to it, and a refresh keeps it", async () => {
    // Two pressings keep the shorter edition the usual one.
    const app = await setup([standard, { ...standard, id: "other" }, deluxe]);
    for (const entry of deluxe.tracks) {
      app.put(`${String(entry.position)} ${entry.title}.flac`, tagged(entry));
    }
    await app.pipeline.importDownload(app.download("Violator Deluxe"), { sourcePath: app.folder });
    await app.refresh();
    expect(app.music.findAlbum(app.itemId)).toMatchObject({
      editionId: "deluxe",
      editionPinned: false,
    });
    expect(app.files()).toHaveLength(3);
  });

  test("an incomplete download waits, and is not looked at again until it changes", async () => {
    const app = await setup();
    const [first, second] = standard.tracks;
    app.put("1.flac", tagged(first ?? track(1, "")));
    const download = app.download("Violator FLAC");
    const attempt = async (): Promise<unknown> =>
      app.pipeline.importDownload(download, { sourcePath: app.folder });
    await expect(attempt()).rejects.toThrow("Track 2 is missing.");
    const asked = app.musicbrainz.requests.length;
    await expect(attempt()).rejects.toBeInstanceOf(ImportWaitsError);
    expect(app.musicbrainz.requests).toHaveLength(asked);
    expect(app.files()).toEqual([]);

    app.put("2.flac", tagged(second ?? track(2, "")));
    await attempt();
    expect(app.files()).toHaveLength(2);
  });

  test("the admin decides which file is which track, and pins the edition", async () => {
    const app = await setup();
    app.put("a.flac", flac({ seconds: 60 }));
    app.put("b.flac", flac({ seconds: 200 }));
    const download = app.download("Violator FLAC");
    await expect(
      app.pipeline.importDownload(download, { sourcePath: app.folder }),
    ).rejects.toBeInstanceOf(ImportWaitsError);
    const same = new Map([
      ["a.flac", "1-1"],
      ["b.flac", "1-1"],
    ]);
    await expect(
      app.pipeline.importDownload(download, {
        sourcePath: app.folder,
        choice: { editionId: "deluxe", tracks: same },
      }),
    ).rejects.toThrow("same track");
    await app.pipeline.importDownload(download, {
      sourcePath: app.folder,
      choice: { editionId: "deluxe", tracks: new Map([["b.flac", "1-3"]]) },
    });
    expect(app.files()).toMatchObject([{ relativePath: `${FOLDER}/03 - Dangerous.flac` }]);
    expect(app.music.findAlbum(app.itemId)).toMatchObject({
      editionId: "deluxe",
      editionPinned: true,
    });
  });

  test("a FLAC replaces the MP3 files only after it is in place", async () => {
    const app = await setup();
    for (const entry of standard.tracks) {
      app.put(
        `${String(entry.position)}.mp3`,
        mp3({ seconds: 60, frames: { TIT2: entry.title, TRCK: String(entry.position) } }),
      );
    }
    await app.pipeline.importDownload(app.download("Violator MP3"), { sourcePath: app.folder });
    expect(app.files().map((file) => file.quality)).toEqual(["MP3 128", "MP3 128"]);

    const better = path.join(app.folder, "better");
    for (const entry of standard.tracks) {
      app.put(`better/${String(entry.position)}.flac`, tagged(entry));
    }
    await app.pipeline.importDownload(app.download("Violator FLAC"), { sourcePath: better });
    expect(app.files().map((file) => file.quality)).toEqual(["FLAC 16bit", "FLAC 16bit"]);
    expect(readdirSync(path.join(app.library, FOLDER)).toSorted()).toEqual([
      "01 - World in My Eyes.flac",
      "02 - Halo.flac",
      "cover.png",
    ]);
  });
});
