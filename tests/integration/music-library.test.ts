/* eslint-disable import/max-dependencies -- the album data goes through several repositories */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createLibraryRepository } from "../../src/core/library/repository";
import type { LibraryRepository } from "../../src/core/library/repository";
import { runMigrations } from "../../src/core/migrations";
import { musicBrainzUserAgent } from "../../src/core/music/client";
import { editionLabel, loadAlbum, pinEdition } from "../../src/core/music/editions";
import { createMusicRepository } from "../../src/core/music/repository";
import type { MusicRepository } from "../../src/core/music/repository";
import { removeRows } from "../../src/core/removed-rows";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { ARTIST_ID, edition, fakeMusicBrainz, releaseGroup, track } from "../fixtures/music";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

interface Setup {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly music: MusicRepository;
  readonly artistId: number;
  readonly itemId: number;
}

const violator = releaseGroup("violator", "Violator");
const singles = releaseGroup("singles", 'Violator: The 12" Singles', {
  primaryType: "Single",
  firstReleaseDate: "2020",
});

function setup(): Setup {
  const { db } = createTestDatabase("cevarr-music-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const music = createMusicRepository(db);
  const artist = music.addArtist({
    providerId: ARTIST_ID,
    name: "Depeche Mode",
    sortName: "Depeche Mode",
    disambiguation: "",
    aliases: ["DM"],
    follow: "none",
    qualityProfileId: null,
    rootFolderId: null,
  });
  music.saveCatalogue(artist.id, [violator, singles]);
  const item = library.upsertItem({
    module: "music",
    type: "album",
    title: "Violator",
    sortTitle: "Violator",
    year: 1990,
    overview: "",
    posterPath: "",
    provider: "musicbrainz",
    providerId: violator.id,
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });
  music.saveAlbum(item.id, {
    artistId: artist.id,
    artistCredit: "Depeche Mode",
    artistIds: [],
    primaryType: "Album",
    secondaryTypes: [],
    releaseDate: "1990-03-19",
  });
  return { db, library, music, artistId: artist.id, itemId: item.id };
}

const standard = edition("standard", [
  track(1, "World in My Eyes"),
  track(2, "Sweetest Perfection"),
]);
const remaster = edition("remaster", standard.tracks, { date: "2006" });
const deluxe = edition("deluxe", [...standard.tracks, track(3, "Dangerous")], {
  date: "2016",
  disambiguation: "deluxe",
});

describe("music repository", () => {
  test("the catalogue knows which albums are items and reports new ones", () => {
    const { music, artistId, itemId } = setup();
    expect(music.listCatalogue(artistId).map((row) => [row.title, row.itemId])).toEqual([
      ['Violator: The 12" Singles', null],
      ["Violator", itemId],
    ]);
    const added = music.saveCatalogue(artistId, [violator, releaseGroup("ultra", "Ultra")]);
    expect(added).toEqual(["ultra"]);
    expect(music.listCatalogue(artistId)).toHaveLength(2);
    expect(music.findArtist(artistId)?.refreshedAt).not.toBeNull();
    expect(music.artistsReadBefore("2000-01-01")).toHaveLength(0);
    expect(music.artistsReadBefore("2999-01-01")).toHaveLength(1);
  });

  test("gives the facts release titles are compared with", () => {
    const { music, itemId } = setup();
    expect(music.albumFacts(itemId)).toEqual({
      title: "Violator",
      artistNames: ["Depeche Mode", "DM"],
      variousArtists: false,
      year: 1990,
      editionYears: [],
      primaryType: "Album",
      secondaryTypes: [],
      otherTitles: ['Violator: The 12" Singles'],
    });
  });

  test("an artist goes only after its albums, and an item takes everything along", () => {
    const { db, music, artistId, itemId } = setup();
    music.saveEdition(itemId, standard, { label: "", pinned: false });
    const file = createMediaFilesRepository(db).createMediaFile({
      itemId,
      path: "/music/1.flac",
      relativePath: "1.flac",
      size: 1,
      quality: "FLAC 16bit",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });
    music.linkTrack(file.id, music.listTracks(itemId)[0]?.id ?? 0);
    expect(music.listArtists()[0]).toMatchObject({ albums: 1, owned: 1 });

    expect(music.deleteArtist(artistId)).toBe(false);
    expect(removeRows(db, "items", itemId)).not.toBeNull();
    expect(music.listTracks(itemId)).toEqual([]);
    expect(music.deleteArtist(artistId)).toBe(true);
    expect(db.query("SELECT * FROM artist_releases").all()).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("a track keeps its file while its recording stays in place", () => {
    const { db, music, itemId } = setup();
    music.saveEdition(itemId, standard, { label: "", pinned: false });
    const [first, second] = music.listTracks(itemId);
    db.run(
      `INSERT INTO media_files (id, item_id, path, relative_path, imported_at) VALUES (1, ${String(itemId)}, 'a', 'a', ''), (2, ${String(itemId)}, 'b', 'b', '')`,
    );
    music.linkTrack(1, first?.id ?? 0);
    music.linkTrack(2, second?.id ?? 0);
    const changed = edition("other", [track(1, "World in My Eyes"), track(2, "Another song")]);
    music.saveEdition(itemId, changed, { label: "", pinned: false });
    expect(music.listTracks(itemId).map((row) => [row.title, row.mediaFileId])).toEqual([
      ["World in My Eyes", 1],
      ["Another song", null],
    ]);
  });
});

describe("editions", () => {
  test("loads the usual edition and the years of all of them", async () => {
    const { library, music, itemId } = setup();
    const musicbrainz = fakeMusicBrainz({
      groups: () => [violator],
      editions: [deluxe, remaster, standard],
    });
    await loadAlbum({ library, music, musicbrainz }, itemId);
    expect(music.findAlbum(itemId)).toMatchObject({
      editionId: "standard",
      editionLabel: "1990, GB, CD, 2 tracks",
      editionPinned: false,
      editionYears: [1990, 2006, 2016],
      artistIds: [ARTIST_ID],
    });
    expect(music.listTracks(itemId)).toHaveLength(2);
  });

  test("a pinned edition stays when the album is read again", async () => {
    const { library, music, itemId } = setup();
    const musicbrainz = fakeMusicBrainz({
      groups: () => [violator],
      editions: [standard, remaster, deluxe],
    });
    const deps = { library, music, musicbrainz };
    await pinEdition(deps, itemId, deluxe);
    await loadAlbum(deps, itemId);
    expect(music.findAlbum(itemId)).toMatchObject({ editionId: "deluxe", editionPinned: true });
    expect(editionLabel(deluxe)).toBe("2016, GB, CD, 3 tracks, deluxe");
    expect(music.listTracks(itemId)).toHaveLength(3);
  });

  test("an edition pinned during the read is not overwritten", async () => {
    const { library, music, itemId } = setup();
    const musicbrainz = fakeMusicBrainz({
      groups: () => [violator],
      editions: [standard, remaster, deluxe],
    });
    const deps = { library, music, musicbrainz };
    const reading = loadAlbum(deps, itemId);
    music.saveEdition(itemId, deluxe, { label: "deluxe", pinned: true });
    await reading;
    expect(music.findAlbum(itemId)?.editionId).toBe("deluxe");
  });
});

describe("the name sent to MusicBrainz", () => {
  test("has a contact only when one was given", () => {
    expect(musicBrainzUserAgent("1.0", "")).toBe("Cevarr/1.0");
    expect(musicBrainzUserAgent("1.0", " https://a.example/(x)\n ")).toBe(
      "Cevarr/1.0 ( https://a.example/x )",
    );
  });
});
