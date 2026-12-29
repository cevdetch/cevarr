import { describe, expect, test } from "bun:test";
import { qualityName } from "../../src/core/releases/known-qualities";
import { namedEpisodes, parseRelease, qualityOf, videoReleaseQuality } from "../../src/core/releases/parser";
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

  test("reads a four-digit episode and what follows it", () => {
    expect(parsedFields("One.Piece.S21E1071.GERMAN.1080p.WEB-DL.x264-GRP")).toMatchObject({
      season: 21,
      episode: 1071,
      year: null,
      language: "German",
      source: "WEB-DL",
    });
  });

  test.each([
    ["One.Piece.S21E1071.1080p.WEB-DL", [1071]],
    ["One.Piece.S21E1071-1080p.WEB-DL", [1071]],
    ["One.Piece.S21E1071-1073.1080p", [1071, 1072, 1073]],
    ["One.Piece.S21E1071E1072.1080p", [1071, 1072]],
    ["One.Piece.S21E1071-E1072.1080p", [1071, 1072]],
    ["One.Piece.S21E05-2020.1080p", [5]],
  ])("reads the episodes of %s", (name, episodes) => {
    expect(namedEpisodes(name)).toEqual({ season: 21, episodes });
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
    ["Show S01 1080p BluRay x265-GRP [Dual Audio]", "GRP"],
    ["Movie.2010.1080p.BluRay.x264-GRP[site]", "GRP"],
    ["Movie.2010.1080p.BluRay.MULTI-GRP", "GRP"],
    ["Spider-Man (2002) 1080p BluRay x264-GRP", "GRP"],
    ["[Group] Spider-Man (1080p)", "Group"],
    ["[Group] Show - 12 (1080p) Dual-Audio", "Group"],
    ["[Group] Show - 12 1080p Multi-Subs [HEVC]", "Group"],
  ])("reads the release group of %s", (title, group) => {
    expect(parseRelease(title).releaseGroup).toBe(group);
  });

  test.each([
    ["Movie.2024.1080p.CAM.x264-GRP", "Pre-release CAM"],
    ["Movie.2024.1080p.HDCAM.WEB.x264", "Pre-release CAM"],
    ["Movie.2024.HDTS.1080p", "Pre-release TELESYNC"],
    ["Movie.2024.1080p.TS.x264-GRP", "Pre-release TELESYNC"],
    ["Movie.2024.HDTC.720p", "Pre-release TELECINE"],
    ["Movie.2024.DVDSCR.XviD", "Pre-release DVDSCR"],
    ["Movie.2024.720p.WEBSCREENER", "Pre-release DVDSCR"],
    ["Movie.2010.R5.XviD", "Pre-release REGIONAL"],
    ["Movie.2009.WORKPRINT.XviD", "Pre-release WORKPRINT"],
    ["Cam.2018.1080p.WEB-DL.x264-GRP", "1080p WEB-DL"],
    ["Cam.2018.1080p.x264-GRP", "1080p Unstated"],
    ["The.Screener.2020.1080p.BluRay-GRP", "1080p BluRay"],
    ["Movie.2010.1080p.ts", "1080p Unstated"],
    ["Movie.2010.COMPLETE.BLURAY-GRP", "1080p BR-DISK"],
    ["Movie.2010.COMPLETE.UHD.BLURAY-GRP", "2160p BR-DISK"],
    ["Movie.2010.BD50.1080p", "1080p BR-DISK"],
    ["Show.Complete.BluRay.1080p.x264-GRP", "1080p BluRay"],
    ["Show.Complete.BluRay.1080p.HEVC-GRP", "1080p BluRay"],
    ["Show.S01E01.1080i.HDTV.MPEG2-GRP", "1080p Raw-HD"],
    ["Show.S01E01.1080i.HDTV.H264-GRP", "1080p HDTV"],
    ["Show.S01E01.720p.HDTVRip", "720p HDTV"],
    ["Show.S01E01.720p.PDTV.x264", "720p HDTV"],
    ["Show.S01E01.PDTV.XviD-GRP", "480p SDTV"],
    ["Show.S01E01.HDTV.x264-GRP", "480p SDTV"],
    ["Show.S01E01.WEB.x264-GRP", "480p WEB"],
    ["Movie.2010.DVDRip.XviD-GRP", "480p DVDRip"],
    ["Movie.2010.DVDR.NTSC", "480p DVD-R"],
    ["Movie.2010.DVD9.PAL", "480p DVD-R"],
    ["Movie.2010.BDRip.x264-GRP", "480p BluRay"],
    ["Movie.2010.1080p.HDDVD", "1080p BluRay"],
    ["[Group] Show - 01-12 [BD 1080p]", "1080p BluRay"],
    ["[SubsPlease] Frieren - 12 (1080p) [ABCDEF12].mkv", "1080p Unstated"],
    ["Movie.2024.1080p.WEB-DLRip", "1080p WEB-Rip"],
    ["Movie 2024 1080p WEB DL", "1080p WEB-DL"],
    ["Show.S01E01.1080p.AMZN.WEB.h264-GRP", "1080p WEB"],
    ["Charlottes.Web.2006.720p.HDTV.x264-GRP", "720p HDTV"],
    ["Charlottes.Web.2006.1080p-GRP", "1080p Unstated"],
    ["Movie.2010.BluRay-GRP", null],
    ["Movie.2010", null],
  ])("judges %s as %s", (title, quality) => {
    const judged = videoReleaseQuality(parseRelease(title));
    expect(judged === null ? null : qualityName(judged)).toBe(quality);
  });

  test("only a release is taken for standard definition, or for unstated", () => {
    expect(qualityOf(parseRelease("Movie.2010.WEB-DL.mkv"))).toBeNull();
    expect(qualityOf(parseRelease("Movie.2010.1080p.mkv"))).toBeNull();
  });

  test("qualityOf returns null when resolution or source missing", () => {
    expect(qualityOf(parseRelease("Movie.2023"))).toBeNull();
    expect(qualityOf(parseRelease("1080p.BluRay"))).toEqual({
      resolution: "1080p",
      source: "BluRay",
    });
  });
});
