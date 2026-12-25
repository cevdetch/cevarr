import { describe, expect, test } from "bun:test";
import { audioFilter } from "../../src/core/releases/audio-filter";
import type { AudioFilter } from "../../src/core/releases/audio-filter";
import { readReleaseAudio } from "../../src/core/releases/release-audio";

const dubFirst = { languages: ["tr", "original"], original: "en" };

function filter(
  marks: readonly string[],
  choice: Parameters<typeof audioFilter>[0] = dubFirst,
): AudioFilter {
  return audioFilter(
    choice,
    marks.map((mark) => readReleaseAudio(`Film.2020.${mark}1080p.WEB.x264-GRP`)),
  );
}

function chips(...args: Parameters<typeof filter>): string[] {
  return filter(...args).groups.map(({ label, count }) => `${label} ${String(count)}`);
}

describe("releases by the languages of a profile", () => {
  test("follow its order", () => {
    const marks = ["", "TURKISH.", "", "GERMAN."];
    expect(chips(marks)).toEqual(["Turkish 1", "Original (English) 2", "Other languages 1"]);
    expect(chips(marks, { ...dubFirst, languages: ["original", "tr"] })).toEqual([
      "Original (English) 2",
      "Turkish 1",
      "Other languages 1",
    ]);
  });

  test.each([
    ["both languages by name", "TURKISH.ENGLISH.", { keys: ["tr", "original"], maybe: [] }],
    ["several without names", "MULTi.", { keys: ["tr", "original"], maybe: ["Turkish"] }],
    ["another and the original", "German.DL.", { keys: ["tr", "original"], maybe: ["Turkish"] }],
    ["nothing, so the original", "", { keys: ["original"], maybe: [] }],
    ["a dub into an unknown language", "DUBBED.", { keys: ["other"], maybe: [] }],
  ])("%s", (_, mark, expected) => {
    expect(filter([mark]).releases).toEqual([expected]);
  });

  test("a language nothing has stays, other languages do not", () => {
    expect(chips([""])).toEqual(["Turkish 0", "Original (English) 1"]);
  });

  test("the original and its name are one choice, at the better place", () => {
    const choice = { languages: ["tr", "de", "original"], original: "tr" };
    expect(chips(["TURKISH.", ""], choice)).toEqual(["Original (Turkish) 2", "German 0"]);
  });

  test("an unknown original language has no name", () => {
    expect(chips(["", "ENGLISH."], { ...dubFirst, original: null })).toEqual([
      "Turkish 0",
      "Original 1",
      "Other languages 1",
    ]);
  });
});

describe("releases of a profile without languages", () => {
  const choice = { languages: [], original: "en" };

  test("are grouped by what was found, the original first and then by count", () => {
    expect(chips(["GERMAN.", "FRENCH.", "FRENCH.", ""], choice)).toEqual([
      "Original (English) 1",
      "French 2",
      "German 1",
    ]);
  });

  test("have no groups when they share one language", () => {
    expect(chips(["", "ENGLISH."], choice)).toEqual([]);
    expect(chips([], choice)).toEqual([]);
  });
});
