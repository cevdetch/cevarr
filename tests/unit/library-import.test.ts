import { describe, expect, test } from "bun:test";
import { movedPath, oldPath } from "../../src/core/library/migrate/paths";
import { closestProfile } from "../../src/core/library/migrate/profiles";
import type { OldProfile } from "../../src/core/library/migrate/types";
import { oldVideoQualityName } from "../../src/core/library/migrate/video-quality";
import { qualityName } from "../../src/core/releases/known-qualities";
import { rulesFor } from "../../src/core/releases/rules";
import type { QualityProfile } from "../../src/core/releases/types";
import { oldMusicQuality } from "../../src/modules/music/lidarr";

describe("paths of the old app", () => {
  test("move from one root to the other", () => {
    expect(movedPath("/movies/Heat (1995)/Heat.mkv", "/movies", "/data/films")).toBe(
      "/data/films/Heat (1995)/Heat.mkv",
    );
    expect(movedPath("/movies/Heat.mkv", "/", "/data")).toBe("/data/movies/Heat.mkv");
  });

  test("outside the old root lead nowhere", () => {
    expect(movedPath("/movies-4k/Heat.mkv", "/movies", "/data")).toBeNull();
    expect(movedPath("/movies/../etc/passwd", "/movies", "/data")).toBeNull();
    expect(movedPath("/movies", "/movies", "/data")).toBeNull();
  });

  test("can be of Windows", () => {
    expect(oldPath("D:\\Movies\\")).toBe("D:/Movies");
    expect(oldPath(String.raw`\\nas\films\Heat`)).toBe("//nas/films/Heat");
    expect(oldPath(String.raw`/movies/AC\DC/`)).toBe(String.raw`/movies/AC\DC`);
    expect(oldPath("/")).toBe("/");
  });
});

/** What Radarr and Sonarr call a quality, and what Cevarr calls it. */
const QUALITIES: readonly (readonly [string, string])[] = [
  ["WORKPRINT", "Pre-release WORKPRINT"],
  ["CAM", "Pre-release CAM"],
  ["TELESYNC", "Pre-release TELESYNC"],
  ["TELECINE", "Pre-release TELECINE"],
  ["DVDSCR", "Pre-release DVDSCR"],
  ["REGIONAL", "Pre-release REGIONAL"],
  ["SDTV", "480p SDTV"],
  ["DVD", "480p DVD"],
  ["DVD-R", "480p DVD-R"],
  ["BR-DISK", "1080p BR-DISK"],
  ["Raw-HD", "1080p Raw-HD"],
  ["HDTV-720p", "720p HDTV"],
  ["HDTV-1080p", "1080p HDTV"],
  ["HDTV-2160p", "2160p HDTV"],
  ["Remux-1080p", "1080p REMUX"],
  ["Remux-2160p", "2160p REMUX"],
  ["Bluray-1080p Remux", "1080p REMUX"],
  ["Bluray-2160p Remux", "2160p REMUX"],
  ["HDTV-480p", "480p HDTV"],
  ["WEBDL-480p", "480p WEB-DL"],
  ["WEBRip-480p", "480p WEB-Rip"],
  ["WEBDL-720p", "720p WEB-DL"],
  ["WEBRip-720p", "720p WEB-Rip"],
  ["WEBDL-1080p", "1080p WEB-DL"],
  ["WEBRip-1080p", "1080p WEB-Rip"],
  ["WEBDL-2160p", "2160p WEB-DL"],
  ["WEBRip-2160p", "2160p WEB-Rip"],
  ["Bluray-480p", "480p BluRay"],
  ["Bluray-576p", "576p BluRay"],
  ["Bluray-720p", "720p BluRay"],
  ["Bluray-1080p", "1080p BluRay"],
  ["Bluray-2160p", "2160p BluRay"],
];

describe("qualities of the old app", () => {
  const known = new Set(rulesFor("movies").qualities.map((quality) => qualityName(quality)));

  test.each(QUALITIES)("%s is %s", (name, expected) => {
    expect(oldVideoQualityName(name)).toBe(expected);
    expect(known.has(expected)).toBe(true);
  });

  test("can be unknown", () => {
    expect(oldVideoQualityName("Unknown")).toBeNull();
  });
});

function profile(id: number, name: string, ...qualities: readonly [string, string][]): QualityProfile {
  const listed = qualities.map(([resolution, source]) => ({ resolution, source }));
  return { id, name, qualities: listed } as unknown as QualityProfile;
}

function old(name: string, ...resolutions: readonly string[]): OldProfile {
  return { id: 9, name, qualities: resolutions.map((resolution) => ({ resolution, source: "WEB-DL" })) };
}

describe("the closest profile", () => {
  const profiles = [
    profile(1, "HD", ["1080p", "WEB-DL"], ["720p", "WEB-DL"]),
    profile(2, "UHD", ["2160p", "WEB-DL"], ["1080p", "WEB-DL"]),
  ];

  test("has the same name, whatever it takes", () => {
    expect(closestProfile(old("uhd", "720p"), profiles, 1)).toBe(2);
  });

  test("or takes the most of the same", () => {
    expect(closestProfile(old("Films", "2160p"), profiles, 1)).toBe(2);
    expect(closestProfile(old("Films", "1080p"), profiles, 1)).toBe(1);
  });

  test("or is the usual one", () => {
    expect(closestProfile(old("Films"), profiles, 1)).toBe(1);
    expect(closestProfile(old("Films"), [], null)).toBeNull();
  });
});

describe("the qualities of Lidarr", () => {
  const RATES = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const NAMES = [
    "FLAC",
    "FLAC 24bit",
    "ALAC",
    "ALAC 24bit",
    "WAV",
    "APE",
    "WavPack",
    "WMA",
    "MP3-VBR-V0",
    "MP3-VBR-V2",
    "AAC-192",
    "AAC-256",
    "AAC-320",
    "AAC-VBR",
    ...[5, 6, 7, 8, 9, 10].map((step) => `OGG Vorbis Q${String(step)}`),
    ...RATES.map((rate) => `MP3-${String(rate)}`),
  ];

  test.each(NAMES)("%s is one of Cevarr", (name) => {
    expect(oldMusicQuality(name)).not.toBeNull();
  });

  test("are told apart, and Unknown is none", () => {
    expect(new Set(NAMES.map((name) => JSON.stringify(oldMusicQuality(name)))).size).toBe(NAMES.length);
    expect(oldMusicQuality("Unknown")).toBeNull();
  });
});
