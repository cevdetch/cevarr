import { describe, expect, test } from "bun:test";
import { qualityName } from "../../src/core/releases/known-qualities";
import { parseRelease } from "../../src/core/releases/parser";
import { videoFileQuality } from "../../src/core/releases/video-file";

function told(name: string, release: string): string | null {
  const quality = videoFileQuality(parseRelease(name), release);
  return quality === null ? null : qualityName(quality);
}

describe("the quality of a video file and its release", () => {
  test.each([
    ["nothing in the name", "Film.mkv", "Film.2020.1080p.BluRay.x264-GRP", "1080p BluRay"],
    ["only a resolution", "Film.1080p.mkv", "Film.2020.1080p.WEB-DL-GRP", "1080p WEB-DL"],
    ["only a source", "Film.2020.BluRay.mkv", "Film.2020.2160p.BluRay-GRP", "2160p BluRay"],
    ["a vaguer source", "Film.2020.WEB.mkv", "Film.2020.1080p.WEB-DL-GRP", "1080p WEB-DL"],
    ["a more exact source", "Film.2020.WEBRip.mkv", "Film.2020.1080p.WEB-GRP", "1080p WEB-Rip"],
    ["a disc copy", "Film.2020.BluRay.mkv", "Film.2020.1080p.BluRay.REMUX-GRP", "1080p REMUX"],
    ["an unstated size", "Film.2020.BDRip.mkv", "Film.2020.1080p.BDRip-GRP", "1080p BluRay"],
    ["a camera recording", "Film.1080p.mkv", "Film.2020.1080p.HDCAM-GRP", "Pre-release CAM"],
    ["an old disc", "film.avi", "Film.2001.DVDRip.XviD-GRP", "480p DVDRip"],
  ])("takes what is missing: %s", (...[, name, release, quality]) => {
    expect(told(name, release)).toBe(quality);
  });

  test.each([
    ["all of it", "Film.2020.720p.WEB-DL.mkv", "Film.2020.1080p.BluRay-GRP", "720p WEB-DL"],
    ["another resolution", "Film.720p.mkv", "Film.2020.1080p.BluRay-GRP", "720p Unstated"],
    ["another source", "Film.2020.WEB-DL.mkv", "Film.2020.1080p.BluRay-GRP", null],
    ["an old disc", "Film.2020.DVDRip.mkv", "Film.2020.1080p.BluRay-GRP", "480p DVDRip"],
  ])("believes the name when it says %s", (...[, name, release, quality]) => {
    expect(told(name, release)).toBe(quality);
  });

  test("keeps a resolution without a source, and guesses no resolution", () => {
    expect(told("Show - 12.mkv", "[Group] Show - 12 (1080p)")).toBe("1080p Unstated");
    expect(told("Show.S01E01.mkv", "Show.S01E01.WEB.h264-GRP")).toBeNull();
    expect(told("Film.mkv", "Film.2020.x264-GRP")).toBeNull();
  });
});
