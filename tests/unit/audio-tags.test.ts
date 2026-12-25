import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { link, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { parseFile } from "music-metadata/node";
import { collectAudio } from "../../src/core/import/audio/collect";
import { readAudio } from "../../src/core/import/audio/read";
import { canWriteTags, tagsNeedCorrection, writeTags } from "../../src/core/import/audio/tags";
import type { WantedTags } from "../../src/core/import/audio/tags";
import { flac, m4a, mp3 } from "../fixtures/audio";

let root = "";
beforeAll(async () => {
  root = await mkdtemp(nodePath.join(tmpdir(), "cevarr-audio-"));
});
afterAll(async () => rm(root, { recursive: true, force: true }));

async function put(name: string, data: Uint8Array): Promise<string> {
  const path = nodePath.join(root, name);
  await Bun.write(path, data);
  return path;
}

const wanted: WantedTags = {
  album: "Violator",
  albumArtist: "Depeche Mode",
  artist: "Depeche Mode",
  title: "Enjoy the Silence",
  track: 6,
  trackTotal: 9,
  disc: 1,
  discTotal: 1,
  date: "1990-03-19",
  releaseId: "11111111-1111-1111-1111-111111111111",
  releaseGroupId: "22222222-2222-2222-2222-222222222222",
  recordingId: "33333333-3333-3333-3333-333333333333",
  trackId: "44444444-4444-4444-4444-444444444444",
  artistIds: ["55555555-5555-5555-5555-555555555555"],
  albumArtistIds: ["55555555-5555-5555-5555-555555555555", "66666666-6666-6666-6666-666666666666"],
};

const expectedTags = {
  title: wanted.title,
  album: wanted.album,
  albumArtist: wanted.albumArtist,
  track: 6,
  trackTotal: 9,
  disc: 1,
  releaseId: wanted.releaseId,
  releaseGroupId: wanted.releaseGroupId,
  recordingId: wanted.recordingId,
  trackId: wanted.trackId,
};

async function numbers(name: string): Promise<unknown[]> {
  const file = await readAudio(await put(name, mp3()));
  return [file.tags.disc, file.tags.track, file.fromName.track];
}

describe("reading audio", () => {
  test("reads format and tags of a FLAC file", async () => {
    const path = await put(
      "read/a.flac",
      flac({ seconds: 200, comments: ["TITLE=Halo", "ALBUMARTIST=Depeche Mode"] }),
    );
    const file = await readAudio(path);
    expect(file.error).toBeNull();
    expect(file.folder).toBe("read");
    expect(file.format).toMatchObject({
      codec: "FLAC",
      lossless: true,
      bitsPerSample: 16,
      sampleRate: 44_100,
      durationMs: 200_000,
    });
    expect(file.tags).toMatchObject({ title: "Halo", albumArtist: "Depeche Mode", track: null });
  });

  test("takes disc and track from the folder and file name", async () => {
    expect(await numbers("Album/CD2/01 - Title.mp3")).toEqual([2, 1, true]);
    expect(await numbers("Album/Disc 2/203 Title.mp3")).toEqual([2, 3, true]);
    expect(await numbers("Album/1-03 Title.mp3")).toEqual([1, 3, true]);
    expect(await numbers("Album/103 Title.mp3")).toEqual([1, 3, true]);
    expect(await numbers("Album/CD2/103 Title.mp3")).toEqual([2, null, false]);
    expect(await numbers("Album/100 Years.mp3")).toEqual([null, null, false]);
    expect(await numbers("Album/7 Rings.mp3")).toEqual([null, null, false]);
  });

  test("returns an error for a file that is not audio", async () => {
    const file = await readAudio(await put("bad.flac", new TextEncoder().encode("not audio")));
    expect(file.error).not.toBeNull();
    expect(file.format.durationMs).toBeNull();
  });

  test("collects audio and CUE sheets in order", async () => {
    const names = ["10.mp3", "2.mp3", "CD2/a.FLAC", "album.cue", "cover.jpg", ".hidden.mp3"];
    const skipped = ["sample.mp3", "01-track-sample.mp3", "Sample/x.mp3", ".dir/y.mp3"];
    await Promise.all(
      [...names, ...skipped, "01 - Sample.mp3"].map(async (name) => put(`walk/${name}`, mp3())),
    );
    const found = await collectAudio(nodePath.join(root, "walk"));
    expect(found.files.map((file) => file.relativePath)).toEqual([
      "01 - Sample.mp3",
      "2.mp3",
      "10.mp3",
      "CD2/a.FLAC",
    ]);
    expect(found.cueSheets.map((file) => file.name)).toEqual(["album.cue"]);
    const single = await collectAudio(nodePath.join(root, "walk/2.mp3"));
    expect(single.files).toHaveLength(1);
    expect(single.files[0]?.size).toBeGreaterThan(0);
  });
});

describe("correcting tags", () => {
  test("corrects a FLAC file and keeps other tags and pictures", async () => {
    const picture = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
    const path = await put(
      "fix.flac",
      flac({ comments: ["TITLE=Wrong", "GENRE=Synth-pop", "MYFIELD=kept"], picture }),
    );
    expect(tagsNeedCorrection(await readAudio(path), wanted)).toBe(true);
    await writeTags(path, wanted);
    const file = await readAudio(path);
    expect(file.tags).toMatchObject(expectedTags);
    expect(tagsNeedCorrection(file, wanted)).toBe(false);
    const { common, native } = await parseFile(path);
    expect(common.genres).toEqual(["Synth-pop"]);
    expect(native.vorbis?.find((tag) => tag.id === "MYFIELD")?.value).toBe("kept");
    expect([...(common.picture?.[0]?.data ?? [])]).toEqual([...picture]);
    expect(common.mbAlbumArtistId).toEqual([...wanted.albumArtistIds]);
  });

  test.each([3, 4] as const)("corrects an MP3 file with an ID3v2.%d tag", async (version) => {
    const path = await put(
      `fix${String(version)}.mp3`,
      mp3({ version, frames: { TIT2: "Wrong", TCON: "Synth-pop", "TXXX:MYFIELD": "kept" } }),
    );
    await writeTags(path, wanted);
    const file = await readAudio(path);
    expect(file.tags).toMatchObject(expectedTags);
    expect(tagsNeedCorrection(file, wanted)).toBe(false);
    const { common, native } = await parseFile(path);
    expect(common.genres).toEqual(["Synth-pop"]);
    const tags = native[`ID3v2.${String(version)}`] ?? [];
    expect(tags.find((tag) => tag.id === "TXXX:MYFIELD")?.value).toBe("kept");
  });

  test("corrects an M4A file", async () => {
    const path = await put("fix.m4a", m4a());
    await writeTags(path, wanted);
    const file = await readAudio(path);
    expect(file.tags).toMatchObject(expectedTags);
  });

  test("accepts tags that differ only in writing, and no disc on a single disc", async () => {
    const path = await put(
      "right.flac",
      flac({
        comments: [
          "TITLE=enjoy the silence!",
          "ALBUM=Violator",
          "ALBUMARTIST=Depeche Mode",
          "TRACKNUMBER=6",
        ],
      }),
    );
    const file = await readAudio(path);
    expect(tagsNeedCorrection(file, wanted)).toBe(false);
    expect(tagsNeedCorrection(file, { ...wanted, disc: 1, discTotal: 2 })).toBe(true);
  });

  test("refuses a file with a second hard link and leaves it alone", async () => {
    const source = await put("seed.flac", flac());
    const other = nodePath.join(root, "library.flac");
    await link(source, other);
    await expect(writeTags(other, wanted)).rejects.toThrow("copy");
    const kept = await Bun.file(source).bytes();
    expect(kept.length).toBe(flac().length);
  });

  test("knows which formats can be written", () => {
    const names = ["a.flac", "a.MP3", "a.m4a", "a.wma", "a.ogg"];
    expect(names.map((name) => canWriteTags(name))).toEqual([true, true, true, false, false]);
  });

  test("the name of an unfinished import does not matter", async () => {
    const files = [flac(), mp3(), m4a()];
    const paths = await Promise.all(
      files.map(async (data, index) => put(`${String(index)}.x.cevarr-tmp-1`, data)),
    );
    await Promise.all(paths.map(async (path) => writeTags(path, wanted)));
    const read = await Promise.all(paths.map(async (path) => readAudio(path)));
    expect(read.map((file) => file.tags.title)).toEqual(files.map(() => wanted.title));
  });
});
