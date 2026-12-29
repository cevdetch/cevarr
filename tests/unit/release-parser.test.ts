import { describe, expect, test } from "bun:test";
import { namedEpisodes, parseRelease, qualityOf } from "../../src/core/releases/parser";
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

  test.each([
    ["Movie.2024.2160p.WEB-DL.HDR10.HEVC-GRP", "HDR10"],
    ["Movie.2024.2160p.WEB-DL.HDR10+.HEVC-GRP", "HDR10+"],
    ["Movie.2024.2160p.WEB-DL.HDR10Plus.HEVC-GRP", "HDR10+"],
    ["Movie.2024.2160p.WEB-DL.HDR10P.HEVC-GRP", "HDR10+"],
    ["Movie.2024.2160p.WEB-DL.DV.HDR10.HEVC-GRP", "Dolby Vision"],
    ["Movie.2024.2160p.WEB-DL.DoVi.HEVC-GRP", "Dolby Vision"],
    ["A.Vision.of.Fire.2020.1080p.BluRay.x264-GRP", null],
    ["WandaVision.S01E01.1080p.WEB-DL-GRP", null],
  ])("reads the dynamic range of %s", (title, hdr) => {
    expect(parseRelease(title).hdr).toBe(hdr);
  });

  test.each([
    ["Movie.2010.UHD.BluRay.1080p.x265-GRP", "1080p"],
    ["Movie.2010.4Kto1080p.BluRay.x265-GRP", "1080p"],
    ["Movie 2010 4K UHD BluRay", "2160p"],
    ["Movie.2010.1080P.BluRay-GRP", "1080p"],
    ["[Group] Show (BD 1920x1080 x265 FLAC)", "1080p"],
    ["Movie 2010 1920x800 BluRay", "1080p"],
    ["Movie 2010 3840x2160 BluRay", "2160p"],
    ["Show S01E01 848x480 DVD", "480p"],
    ["Movie.2010.720.BluRay", "720p"],
    ["Movie.2010.BluRay", null],
  ])("reads the resolution of %s", (title, resolution) => {
    expect(parseRelease(title).resolution).toBe(resolution);
  });

  test("does not take the size of a picture for an episode", () => {
    expect(parseRelease("Show - 05 (848x480)")).toMatchObject({ season: null, episode: null });
    expect(namedEpisodes("Show - 05 (848x480)")).toBeNull();
    expect(namedEpisodes("Show 1x05 (848x480)")).toEqual({ season: 1, episodes: [5] });
  });

  test.each([
    ["Show.S01E01.1080p.WEB-DL", null],
    ["Movie 2010 1080p Blu-Ray", null],
    ["Movie.2010.1080p.BluRay.DTS-HD", null],
    ["Movie.2010.1080p.WEB-DL.H-264", null],
    ["Show.S01-S05", null],
    ["Movie.2010.1080p.WEB-DL.DTS-HD-GRP", "GRP"],
    ["[SubsPlease] Frieren - 12 (1080p) [ABCDEF12].mkv", "SubsPlease"],
    ["[Erai-raws] One Piece - 1071v2 [1080p][Multiple Subtitle]", "Erai-raws"],
    ["[Anime Time] Show 01-12 (BD 1080p)", "Anime Time"],
    ["[EZTV] Show.S01E01.720p.HDTV.x264-GRP", "GRP"],
    ["[www.example.com] Movie 2010 1080p", null],
    ["[example.org] Movie 2010 1080p", null],
    ["[1080p] Movie 2010", null],
  ])("reads the release group of %s", (title, group) => {
    expect(parseRelease(title).releaseGroup).toBe(group);
  });

  test("qualityOf returns null when resolution or source missing", () => {
    expect(qualityOf(parseRelease("Movie.2023"))).toBeNull();
    expect(qualityOf(parseRelease("1080p.BluRay"))).toEqual({
      resolution: "1080p",
      source: "BluRay",
    });
  });
});
