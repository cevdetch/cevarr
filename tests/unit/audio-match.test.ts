import { describe, expect, test } from "bun:test";
import { bestEdition, matchTracks } from "../../src/core/import/audio/match";
import type { EditionTrack } from "../../src/core/import/audio/match";
import type { AudioFile, AudioTags } from "../../src/core/import/audio/read";

const TITLES = ["World in My Eyes", "Sweetest Perfection", "Personal Jesus", "Halo"];

function track(position: number, over: Partial<EditionTrack> = {}): EditionTrack {
  return {
    disc: 1,
    position,
    title: TITLES[position - 1] ?? `Song ${String(position)}`,
    artistCredit: "Depeche Mode",
    lengthMs: 180_000 + position * 30_000,
    recordingId: `recording-${String(position)}`,
    trackId: `track-${String(position)}`,
    ...over,
  };
}

const album = [1, 2, 3, 4].map((position) => track(position));

function file(name: string, tags: Partial<AudioTags> = {}, durationMs: number | null = null): AudioFile {
  return {
    path: `/music/${name}`,
    name,
    size: 1,
    folder: "music",
    format: {
      codec: "FLAC",
      lossless: true,
      bitsPerSample: 16,
      sampleRate: 44_100,
      bitrateKbps: null,
      variable: false,
      durationMs,
    },
    tags: {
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
      ...tags,
    },
    fromName: { track: false, disc: false },
    error: null,
  };
}

function tagged(source: EditionTrack, over: Partial<AudioTags> = {}): AudioFile {
  return file(
    `${String(source.position)}.flac`,
    { title: source.title, track: source.position, disc: source.disc, ...over },
    source.lengthMs,
  );
}

const placed = (files: readonly AudioFile[], tracks = album): string[] =>
  matchTracks(files, tracks).pairs.map((pair) => pair.file.name);

describe("matching files to tracks", () => {
  test("a well tagged album is clear", () => {
    const result = matchTracks(
      album.map((entry) => tagged(entry)),
      album,
    );
    expect(result.clear).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test.each(["(feat. Sampha)", "(Featuring Blxst & Amanda Reifer)", "[ft. Drake]", "feat. Drake"])(
    "guests in a title do not count: %s",
    (guests) => {
      const files = album.map((entry) => tagged(entry, { title: `${entry.title} ${guests}` }));
      expect(matchTracks(files, album).clear).toBe(true);
    },
  );

  test("file names alone are enough when lengths agree", () => {
    const files = album.map((entry) => file(`0${String(entry.position)} - ${entry.title}.flac`, {}, entry.lengthMs));
    expect(matchTracks(files, album).clear).toBe(true);
  });

  test("ids win over names and numbers", () => {
    const files = [
      file("a.flac", { trackId: "track-2", track: 1 }),
      file("b.flac", { recordingId: "recording-1", track: 2 }),
    ];
    expect(placed(files, album.slice(0, 2))).toEqual(["b.flac", "a.flac"]);
  });

  test("a recording id on two tracks decides nothing", () => {
    const tracks = [track(1, { recordingId: "same" }), track(2, { recordingId: "same" })];
    const files = tracks.map((entry) => tagged(entry, { recordingId: "same" })).toReversed();
    expect(placed(files, tracks)).toEqual(["1.flac", "2.flac"]);
  });

  test("swapped numbers are sorted out by titles", () => {
    const files = [
      file("a.flac", { title: TITLES[0] ?? "", track: 2 }),
      file("b.flac", { title: TITLES[1] ?? "", track: 1 }),
    ];
    const result = matchTracks(files, album.slice(0, 2));
    expect(result.pairs.map((pair) => pair.file.name)).toEqual(["a.flac", "b.flac"]);
    expect(result.clear).toBe(true);
  });

  test.each([
    "Halo (2017 Remastered)",
    "Halo [Remastered 2017]",
    "Halo - 2017 Remaster",
    "Halo (Digitally Remastered)",
    "Halo (Explicit)",
    "Halo [Explicit]",
    "Halo (Bonus Track)",
    "Halo (bonus)",
  ])("a note about the release does not make another title: %s", (title) => {
    const tracks = [track(4)];
    expect(matchTracks([file("a.flac", { title, track: 4 }, 300_000)], tracks).clear).toBe(true);
    expect(matchTracks([file(`04. Depeche Mode - ${title}.flac`, { track: 4 }, 300_000)], tracks).clear).toBe(true);
  });

  test.each(["Halo (Live)", "Halo (Goldfrapp Remix)", "Halo (Acoustic Version)", "Halo (Live) [2017 Remastered]"])(
    "another recording keeps its own title: %s",
    (title) => {
      expect(matchTracks([file("a.flac", { title, track: 4 }, 300_000)], [track(4)]).clear).toBe(false);
    },
  );

  test("swapped numbers without titles are not clear", () => {
    const files = [file("a.flac", { track: 2 }, 210_000), file("b.flac", { track: 1 }, 240_000)];
    expect(matchTracks(files, album.slice(0, 2)).clear).toBe(false);
  });

  test("numbers alone do not prove a pair", () => {
    const files = album.map((entry) =>
      file(`track${String(entry.position)}.flac`, {
        track: entry.position,
      }),
    );
    const result = matchTracks(files, album);
    expect(result.pairs).toHaveLength(4);
    expect(result.clear).toBe(false);
  });

  test("a length far off is not clear", () => {
    const files = album.map((entry) => tagged(entry));
    files[0] = file("1.flac", { title: TITLES[0] ?? "", track: 1 }, 400_000);
    expect(matchTracks(files, album).clear).toBe(false);
  });

  test("says what is missing and what is left over", () => {
    const files = album.slice(0, 3).map((entry) => tagged(entry));
    const extra = file("bonus.flac", { title: "Interview" }, 900_000);
    const result = matchTracks([...files, extra], album);
    expect(result.clear).toBe(false);
    expect(result.reasons).toEqual(["Track 4 is missing.", '"bonus.flac" belongs to no track.']);
  });

  test("keeps discs apart", () => {
    const tracks = [track(1), track(1, { disc: 2, trackId: "other", recordingId: "other" })];
    const files = [
      file("2-01.flac", { disc: 2, track: 1 }, 210_000),
      file("1-01.flac", { disc: 1, track: 1 }, 210_000),
    ];
    const result = matchTracks(files, tracks);
    expect(result.pairs.map((pair) => pair.file.name)).toEqual(["1-01.flac", "2-01.flac"]);
    expect(result.clear).toBe(true);
  });

  test("an unreadable file is never placed", () => {
    const broken = { ...tagged(track(1)), error: "bad" };
    const result = matchTracks([broken], [track(1)]);
    expect(result.reasons).toEqual(["Track 1 is missing.", '"1.flac" cannot be read.']);
  });

  test("asks for a split when one file holds the album", () => {
    const result = matchTracks([file("album.flac", {}, 1_000_000)], album);
    expect(result.reasons).toEqual(["One file holds the whole album; split it first."]);
  });

  test("picks the clear edition, else the closest", () => {
    const short = { name: "short", tracks: album.slice(0, 3) };
    const full = { name: "full", tracks: album };
    const files = album.map((entry) => tagged(entry));
    expect(bestEdition(files, [short, full])?.edition.name).toBe("full");
    expect(bestEdition(files.slice(0, 2), [full, short])?.edition.name).toBe("short");
    expect(bestEdition(files, [])).toBeNull();
  });
});
