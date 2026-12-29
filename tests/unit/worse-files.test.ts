import { describe, expect, test } from "bun:test";
import { parseRelease, qualityOf } from "../../src/core/releases/parser";
import { defaultProfileFor, findQuality } from "../../src/core/releases/quality";
import type { QualityProfile } from "../../src/core/releases/types";
import { improves, isWorse, lossOf } from "../../src/core/releases/wanted";
import type { ComparedFile } from "../../src/core/releases/wanted";

function never(): never {
  throw new Error("The name holds no quality");
}

function compared(quality: string | null, relativePath = "Film.mkv", language = ""): ComparedFile {
  return { quality, relativePath, language, releaseTitle: null };
}

/** A file of an import, under the name it arrived with, from a release. */
function arriving(releaseTitle: string, fileName = `${releaseTitle}.mkv`): ComparedFile {
  const parsed = parseRelease(fileName);
  const quality = qualityOf(parsed);
  return {
    quality: quality === null ? null : `${quality.resolution} ${quality.source}`,
    relativePath: "Film.mkv",
    language: "",
    releaseTitle,
    fileName,
  };
}

function listing(...qualities: readonly string[]): QualityProfile {
  return {
    ...defaultProfileFor("movies"),
    qualities: qualities.map((name) => {
      const [resolution = "", source = ""] = name.split(" ");
      return { resolution, source };
    }),
    cutoff: 0,
    languages: [],
  };
}

function loses(
  next: readonly ComparedFile[],
  current: readonly ComparedFile[],
  profile: QualityProfile = listing("1080p WEB-DL", "1080p WEB-Rip"),
): boolean {
  return isWorse(next, current, { profile, original: "en" });
}

describe("qualities the profile does not list", () => {
  test.each([
    ["1080p WEB-DL", "2160p REMUX", true],
    ["480p DVDRip", "1080p WEB-Rip", true],
    ["1080p WEB-DL", "1080p REMUX", true],
    ["2160p REMUX", "1080p WEB-DL", false],
    ["1080p BluRay", "1080p WEB-DL", false],
    ["1080p WEB-DL", "1080p BluRay", true],
    ["1080p WEB", "1080p WEB-DL", false],
    ["1080p WEB-DL", "1080p WEB", false],
    ["1080p WEB-Rip", "1080p WEB", true],
    ["1080p HDTV", "1080p WEB-Rip", true],
    ["1080p DVD", "1080p HDTV", true],
    ["1080p HDTV-Rip", "1080p DVD", true],
    ["720p REMUX", "1080p HDTV", true],
  ])("%s over %s is a loss: %p", (next, current, expected) => {
    expect(loses([compared(next)], [compared(current)])).toBe(expected);
  });

  test("two the profile lists go by its order", () => {
    const profile = listing("720p WEB-DL", "1080p BluRay");

    expect(loses([compared("1080p BluRay")], [compared("720p WEB-DL")], profile)).toBe(true);
    expect(loses([compared("720p WEB-DL")], [compared("1080p BluRay")], profile)).toBe(false);
  });
});

describe("what a file of an import is taken to be", () => {
  test.each([
    ["Film.2020.1080p.WEB-DL.x264-GRP", "Film.2020.1080p.WEB.h264.mkv", false],
    ["Film.2020.1080p.WEB-DL.x264-GRP", "Film.2020.1080p.WEBRip.mkv", false],
    ["Film.2020.1080p.WEB-DL.x264-GRP", "film.mkv", false],
    ["Film.2020.1080p.WEB-DL.x264-GRP", "Film.2020.720p.WEB-DL.mkv", true],
    ["Film.2020.1080p.WEB-DL.x264-GRP", "Film.720p.mkv", true],
    ["Film.2020.720p.WEB-DL.x264-GRP", "Film.2020.1080p.BluRay.mkv", true],
  ])("release %s with %s over a 1080p WEB-Rip is a loss: %p", (release, name, expected) => {
    expect(loses([arriving(release, name)], [compared("1080p WEB-Rip")])).toBe(expected);
  });

  test("whatever the planner grabs as an upgrade is not refused by its import", () => {
    const names = [
      "2160p REMUX",
      "2160p WEB-DL",
      "1080p BluRay",
      "1080p WEB-DL",
      "1080p WEBRip",
      "1080p HDTV",
      "720p BluRay",
      "720p WEB-DL",
      "480p DVDRip",
    ];
    const qualities = names.map((name) => name.replace("WEBRip", "WEB-Rip"));
    const profiles = [
      { ...listing(...qualities), cutoff: 0 },
      { ...listing(...qualities.toReversed()), cutoff: 0 },
    ];
    let grabbed = 0;
    for (const profile of profiles) {
      for (const current of names) {
        for (const next of names) {
          const [resolution = "", source = ""] = next.split(" ");
          const release = `Film.2020.${resolution}.${source}.x264-GRP`;
          const onDisk = {
            ...compared(null),
            releaseTitle: `Film.2020.${current.replace(" ", ".")}`,
          };
          const qualityIndex = findQuality(profile, qualityOf(parseRelease(release)) ?? never());
          const upgradeFrom = findQuality(
            profile,
            qualityOf(parseRelease(onDisk.releaseTitle)) ?? never(),
          );
          const target = { itemId: 1, episodeId: null, upgradeFrom, languageFrom: null };
          if (!improves({ qualityIndex, audio: null }, target, profile)) {
            continue;
          }
          grabbed += 1;
          const inside = [
            "film.mkv",
            `Film.${resolution}.mkv`,
            release,
            ...["WEB", "WEBRip", "HDTV"].map((other) => `Film.${resolution}.${other}.mkv`),
          ];
          for (const name of inside) {
            expect(
              loses([arriving(release, name)], [onDisk], profile),
              `${release} (${name}) over ${current}`,
            ).toBe(false);
          }
        }
      }
    }
    expect(grabbed).toBeGreaterThan(30);
  });
});

describe("a source that is not stated", () => {
  const file = { ...compared(null, "[Group] Show - 12 (1080p).mkv"), releaseTitle: null };
  const better = arriving("Show.S01E12.1080p.WEB-DL-GRP");

  test("is known where the profile lists it", () => {
    const profile = listing("1080p WEB-DL", "1080p Unstated");
    expect(loses([file], [better], profile)).toBe(true);
    expect(lossOf([file], [better], { profile, original: "en" })).toBe("worse");
    expect(loses([better], [file], profile)).toBe(false);
  });

  test("stays unknown where it does not", () => {
    const profile = listing("1080p WEB-DL");
    expect(lossOf([file], [better], { profile, original: "en" })).toBe("unread");
  });
});

describe("files of unknown quality", () => {
  test("on disk, such as an extra, do not turn the comparison off", () => {
    const extra = compared(null, "behind the scenes.mkv");

    expect(loses([compared("1080p WEB-DL")], [compared("2160p REMUX"), extra])).toBe(true);
    expect(loses([compared("1080p WEB-DL")], [extra, compared("720p WEB-DL")])).toBe(false);
    expect(loses([compared("1080p WEB-DL")], [extra])).toBe(false);
  });

  test("arriving over a known one is a loss", () => {
    const nameless = arriving("Film.2020.x264-GRP");
    const camera = arriving("Film.2020.HDCAM.x264-GRP");
    const profile = listing("1080p WEB-DL");
    const context = { profile, original: "en" };

    expect(lossOf([nameless], [compared("480p DVD")], context)).toBe("unread");
    expect(lossOf([camera], [compared("480p DVD")], context)).toBe("worse");
    expect(lossOf([nameless], [compared(null)], { profile, original: "en" })).toBeNull();
    const heard = { ...profile, languages: ["tr"] };
    const unheard = { ...nameless, language: null };
    expect(lossOf([unheard], [compared("480p DVD")], { profile: heard, original: "en" })).toBe(
      "unread",
    );
  });
});

describe("files whose audio cannot be judged", () => {
  const remux = compared("2160p REMUX");
  const small = arriving("Film.2020.480p.HDTV.x264-GRP");
  const profile = { ...listing("1080p WEB-DL"), languages: ["tr", "en"] };

  test.each(["und", "", null])("are still compared by quality: %p", (language) => {
    expect(loses([small], [{ ...remux, language }], profile)).toBe(true);
    const bigger = [arriving("Film.2020.2160p.REMUX-GRP")];
    expect(loses(bigger, [{ ...compared("480p DVD"), language }], profile)).toBe(false);
  });

  test("as are those of an item whose original language is unknown", () => {
    const wanted = { ...profile, languages: ["original"] };
    const current = [{ ...remux, language: "en" }];

    expect(isWorse([small], current, { profile: wanted, original: null })).toBe(true);
  });

  test("on the way in, leave the language to the release", () => {
    const current = [{ ...remux, language: "en" }];
    const turkish = { ...arriving("Film.2020.TURKISH.720p.WEB-DL-GRP"), language: null };
    const upgrade = { qualityIndex: -1, audio: { best: 0, proven: 0 } };
    const target = { itemId: 1, episodeId: null, upgradeFrom: 0, languageFrom: 2 };

    expect(improves(upgrade, target, profile)).toBe(true);
    expect(loses([turkish], current, profile)).toBe(false);
  });

  test("the language is that of every file on disk, not only those of a known quality", () => {
    const film = compared(null, "Film.mkv", "tr");
    const trailer = compared("480p DVD", "trailer.mkv", "en");
    const english = { ...arriving("Film.2020.1080p.WEB-DL-GRP"), language: "en" };

    expect(loses([english], [film, trailer], profile)).toBe(true);
  });
});

function tracks(quality: string, count: number, language: string | null = ""): ComparedFile[] {
  return Array.from({ length: count }, (_, index) => ({
    quality,
    relativePath: `${String(index)}.flac`,
    language,
    releaseTitle: null,
  }));
}

describe("an album is judged by its best, its worst and its share of tracks", () => {
  const profile = { ...defaultProfileFor("music"), languages: ["tr"] };
  const mixed = [...tracks("MP3 320", 11), ...tracks("FLAC 16bit", 1)];

  test("on both sides, whatever languages the profile names", () => {
    expect(loses(mixed, tracks("FLAC 16bit", 12), profile)).toBe(true);
    expect(loses(tracks("FLAC 16bit", 12), mixed, profile)).toBe(false);
    const unread = tracks("FLAC 16bit", 12, null);
    expect(loses(mixed, unread, profile)).toBe(true);
  });

  const mostly = [...tracks("FLAC 16bit", 11), ...tracks("MP3 320", 1)];

  test.each([
    { name: "no FLAC over mostly FLAC", next: tracks("MP3 320", 12), current: mostly, lost: true },
    { name: "no FLAC over one FLAC", next: tracks("MP3 320", 12), current: mixed, lost: true },
    { name: "fewer FLAC tracks", next: mixed, current: mostly, lost: true },
    { name: "more FLAC tracks", next: mostly, current: mixed, lost: false },
    { name: "the same mix", next: mixed, current: mixed, lost: false },
    { name: "all FLAC over a mix", next: tracks("FLAC 16bit", 12), current: mostly, lost: false },
    {
      name: "all MP3 320 over MP3 192",
      next: tracks("MP3 320", 12),
      current: tracks("MP3 192", 12),
      lost: false,
    },
  ])("$name is a loss: $lost", ({ next, current, lost }) => {
    expect(loses(next, current, profile)).toBe(lost);
  });
});
