import { describe, expect, test } from "bun:test";
import type { AudioFile, AudioTags } from "../../src/core/import/audio/read";
import type { FoundFile } from "../../src/core/library/scan/files";
import { bareTitle, namesOfEbook } from "../../src/modules/books/scan/names";
import { groupAlbums, splitAlbums } from "../../src/modules/music/scan/albums";
import type { ReadFile } from "../../src/modules/music/scan/albums";

const NO_TAGS: AudioTags = {
  title: null,
  artist: null,
  album: null,
  albumArtist: null,
  track: null,
  trackTotal: null,
  disc: null,
  discTotal: null,
  year: null,
  date: null,
  releaseId: null,
  releaseGroupId: null,
  recordingId: null,
  trackId: null,
};

function file(relativePath: string): FoundFile {
  return { path: `/media/${relativePath}`, relativePath, size: 1 };
}

function read(relativePath: string, tags: Partial<AudioTags> = {}): ReadFile {
  const audio: AudioFile = {
    path: `/media/${relativePath}`,
    name: relativePath,
    size: 1,
    folder: "",
    format: {
      codec: "flac",
      lossless: true,
      bitsPerSample: null,
      sampleRate: null,
      bitrateKbps: null,
      variable: false,
      durationMs: null,
    },
    tags: { ...NO_TAGS, ...tags },
    fromName: { track: false, disc: false },
    error: null,
  };
  return { file: file(relativePath), audio };
}

function albums(files: readonly ReadFile[]): readonly unknown[] {
  return splitAlbums(files).map(({ title, artist, year, files: inside }) => [title, artist, year, inside.length]);
}

describe("albums by their folders", () => {
  test("discs are one album", () => {
    const found = groupAlbums(
      ["A/Best (2004)/CD1/1.flac", "A/Best (2004)/Disc 2/1.flac", "A/More CD1/1.flac", "A/More CD2/1.flac"].map(
        (name) => file(name),
      ),
    );
    expect(found.map(({ title, year, files }) => [title, year, files.length])).toEqual([
      ["Best", 2004, 2],
      ["More", null, 2],
    ]);
  });

  test.each([
    ["Air/Moon Safari (1998)", "Moon Safari", "Air", 1998],
    ["Air/1998 - Moon Safari", "Moon Safari", "Air", 1998],
    ["Air - Moon Safari (1998) [FLAC]", "Moon Safari", "Air", 1998],
    ["Air/Air - Moon Safari", "Moon Safari", "Air", null],
    ["Air/Live - Part One", "Live - Part One", "Air", null],
    ["Prince/1999", "1999", "Prince", null],
  ])("%s", (folder, ...names) => {
    expect(albums([read(`${folder}/1.flac`)])).toEqual([[...names, 1]]);
  });
});

describe("albums by their tags", () => {
  test("one folder can hold several", () => {
    const files = [
      read("Mix/1.flac", { album: "One", albumArtist: "A" }),
      read("Mix/2.flac", { album: "Two", albumArtist: "B" }),
      read("Mix/3.flac", { album: "One (Disc 2)", albumArtist: "A" }),
    ];
    expect(albums(files)).toEqual([
      ["One", "A", null, 2],
      ["Two", "B", null, 1],
    ]);
  });

  test("a track without tags joins the only album", () => {
    expect(albums([read("X/1.flac", { album: "One", artist: "A" }), read("X/2.flac")])).toEqual([
      ["One", "A", null, 2],
    ]);
  });

  test("short names of various artists are read as one", () => {
    expect(albums([read("X/1.flac", { album: "Hits", albumArtist: "VA" })])).toEqual([
      ["Hits", "Various Artists", null, 1],
    ]);
  });
});

describe("the names of a book", () => {
  test.each([
    ["Artemis (12)", "Artemis"],
    ["2017 - Artemis", "Artemis"],
    ["Book 3 - The Last Wish (Unabridged)", "The Last Wish"],
    ["Project.Hail.Mary", "Project Hail Mary"],
    ["Artemis: A Novel", "Artemis"],
    ["1984", "1984"],
  ])("%s", (name, title) => {
    expect(bareTitle(name)).toBe(title);
  });

  test("come from the folders when the file says nothing", () => {
    expect(namesOfEbook(file("Andy Weir/Artemis - Andy Weir.epub"), null)[0]).toEqual({
      title: "Artemis",
      people: ["Andy Weir"],
    });
    expect(namesOfEbook(file("Artemis - Andy Weir.epub"), null)).toContainEqual({
      title: "Artemis",
      people: ["Andy Weir"],
    });
  });
});
