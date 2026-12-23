import { describe, expect, test } from "bun:test";
import { parseRelease, qualityOf } from "../../src/core/releases/parser";
import type { ParsedRelease } from "../../src/core/releases/types";

function parsedFields(title: string): Omit<ParsedRelease, "title" | "audio"> {
  const parsed = parseRelease(title);
  return {
    resolution: parsed.resolution,
    source: parsed.source,
    codec: parsed.codec,
    hdr: parsed.hdr,
    language: parsed.language,
    releaseGroup: parsed.releaseGroup,
    season: parsed.season,
    episode: parsed.episode,
    year: parsed.year,
    proper: parsed.proper,
    repack: parsed.repack,
  };
}

describe("release parser", () => {
  test("parses a 1080p BluRay HEVC HDR English release with group", () => {
    expect(parsedFields("The.Movie.2023.1080p.BluRay.HEVC.HDR.English-GROUP")).toEqual({
      resolution: "1080p",
      source: "BluRay",
      codec: "HEVC",
      hdr: "HDR",
      language: "English",
      releaseGroup: "GROUP",
      season: null,
      episode: null,
      year: 2023,
      proper: false,
      repack: false,
    });
  });

  test("parses 4k UHD remux Dolby Vision", () => {
    expect(parsedFields("Show.S01E01.2160p.UHD.REMUX.Dolby.Vision-GROUP")).toEqual({
      resolution: "2160p",
      source: "REMUX",
      codec: null,
      hdr: "Dolby Vision",
      language: null,
      releaseGroup: "GROUP",
      season: 1,
      episode: 1,
      year: null,
      proper: false,
      repack: false,
    });
  });

  test("parses 720p WEB-DL x264 season pack", () => {
    expect(parsedFields("Show.S02-720p.WEB-DL.x264-GROUP")).toEqual({
      resolution: "720p",
      source: "WEB-DL",
      codec: "H.264",
      hdr: null,
      language: null,
      releaseGroup: "GROUP",
      season: 2,
      episode: null,
      year: null,
      proper: false,
      repack: false,
    });
  });

  test("parses proper and repack flags", () => {
    expect(parsedFields("Movie.2022.1080p.WEB-DL.Proper-GROUP")).toEqual({
      resolution: "1080p",
      source: "WEB-DL",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: "GROUP",
      season: null,
      episode: null,
      year: 2022,
      proper: true,
      repack: false,
    });
    expect(parsedFields("Movie.2022.1080p.WEB-DL.Repack-GROUP")).toEqual({
      resolution: "1080p",
      source: "WEB-DL",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: "GROUP",
      season: null,
      episode: null,
      year: 2022,
      proper: false,
      repack: true,
    });
  });

  test("parses 1080i HDTV with no group", () => {
    expect(parsedFields("Show.E04.1080i.HDTV")).toEqual({
      resolution: "1080i",
      source: "HDTV",
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      season: null,
      episode: null,
      year: null,
      proper: false,
      repack: false,
    });
  });

  test("parses language variants", () => {
    expect(parsedFields("Movie.2021.1080p.BluRay.Japanese-GROUP").language).toBe("Japanese");
    expect(parsedFields("Movie.2021.1080p.BluRay.MULTI-GROUP").language).toBe("MULTI");
    expect(parsedFields("Movie.2021.1080p.BluRay.German-GROUP").language).toBe("German");
  });

  test("treats trailing year as year not release group", () => {
    expect(parsedFields("Movie.2023.1080p.BluRay-2023").releaseGroup).toBeNull();
  });

  test("qualityOf returns null when resolution or source missing", () => {
    expect(qualityOf(parseRelease("Movie.2023"))).toBeNull();
    expect(qualityOf(parseRelease("1080p.BluRay"))).toEqual({
      resolution: "1080p",
      source: "BluRay",
    });
  });
});
