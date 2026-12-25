import { describe, expect, test } from "bun:test";
import { audioStanding, filesStanding } from "../../src/core/releases/audio-standing";
import type { FileAudio } from "../../src/core/releases/audio-standing";
import { readReleaseAudio } from "../../src/core/releases/release-audio";

const NEVER = Number.POSITIVE_INFINITY;
const dubFirst = { languages: ["fr", "original"], original: "en" };

function standing(marks: string, choice = dubFirst): (number | null)[] {
  const audio = readReleaseAudio(`Film.2020.${marks}1080p.WEB.x264-GRP`);
  const found = audioStanding(choice, audio);
  return found === null ? [null] : [found.best, found.proven];
}

describe("how a release fits the audio languages of a profile", () => {
  test.each([
    ["the dub", "FRENCH.", [0, 0]],
    ["several languages, the dub named", "MULTi.VFF.", [0, 0]],
    ["several languages without names", "MULTi.", [1, 2]],
    ["nothing, so the original", "", [2, 2]],
    ["the original by name", "ENGLISH.", [2, 2]],
    ["another language", "GERMAN.", [null]],
    ["another language and the original", "German.DL.", [1, 2]],
    ["a dub into an unknown language", "DUBBED.", [null]],
  ])("%s", (_, marks, expected) => {
    expect(standing(marks)).toEqual(expected);
  });

  test("everything fits a profile without languages", () => {
    expect(standing("GERMAN.", { languages: [], original: "en" })).toEqual([0, 0]);
  });

  test("a chosen language that is the original one needs no mark", () => {
    expect(standing("", { languages: ["fr"], original: "fr" })).toEqual([0, 0]);
    expect(standing("", { languages: ["fr"], original: "en" })).toEqual([null]);
    expect(standing("MULTi.", { languages: ["fr"], original: "en" })).toEqual([1, NEVER]);
  });

  test("with an unknown original only a release without marks counts as it", () => {
    const choice = { languages: ["original"], original: null } as const;
    expect(audioStanding(choice, readReleaseAudio("Film.2020.1080p"))?.best).toBe(0);
    expect(audioStanding(choice, readReleaseAudio("Film.2020.FRENCH.1080p"))).toBeNull();
  });
});

function file(language: string | null, releaseTitle: string | null = null): FileAudio {
  return { language, releaseTitle, name: "Film (2020) - 1080p WEB-DL.mkv" };
}

describe("how files fit the audio languages of a profile", () => {
  test.each([
    ["the tracks decide over the title", file("fr", "Film.2020.1080p.WEB"), 0],
    ["the original only", file("en"), 2],
    ["neither", file("de"), 4],
    ["a track without a language could be the dub", file("en,und"), 1],
    ["unreadable: the title decides", file("", "Film.2020.FRENCH.1080p.WEB"), 0],
    ["unreadable, without a title", file(""), null],
    ["not read yet", file(null, "Film.2020.1080p.WEB"), null],
  ])("%s", (_, entry, expected) => {
    expect(filesStanding(dubFirst, [entry])).toBe(expected);
  });

  test("the best file counts, and one unknown file keeps them all", () => {
    expect(filesStanding(dubFirst, [file("en"), file("fr")])).toBe(0);
    expect(filesStanding(dubFirst, [file("en"), file(null)])).toBeNull();
  });

  test("files are kept while the original language is not known", () => {
    expect(filesStanding({ ...dubFirst, original: null }, [file("en")])).toBeNull();
  });
});
