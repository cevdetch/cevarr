import { describe, expect, test } from "bun:test";
import { readReleaseAudio, UNMARKED } from "../../src/core/releases/release-audio";

const multi = true;
const dubbed = true;

describe("audio languages of a release title", () => {
  test.each([
    ["Heat.1995.TRUEFRENCH.1080p.BluRay.x264-GRP", { languages: ["fr"] }],
    ["Heat (1995) French Dub [1080p]", { languages: ["fr"] }],
    ["Heat.1995.1080p.WEB-DL.H.264.iTA-GRP", { languages: ["it"] }],
    ["Heat.1995.iTA-ENG.1080p.BluRay.x264-GRP", { languages: ["it", "en"] }],
    ["Heat.1995.1080p.WEB.[DE+EN].x265-GRP", { languages: ["de", "en"] }],
    ["Show.S01E01.GERMAN.720p.HDTV.x264-GRP", { languages: ["de"] }],
    ["Show.S01.Turkish.1080p.WEB.x264-GRP", { languages: ["tr"] }],
    ["Show.S01E02.Der.Anfang.German.DL.1080p.WEB.x264-GRP", { languages: ["de"], multi }],
    ["Heat 1995 1080p BluRay Türkçe Dublaj", { languages: ["tr"] }],
    ["Heat 1995 1080p BluRay TÜRKÇE DUBLAJ", { languages: ["tr"] }],
    ["Heat.1995.1080p.BluRay.TRDUB.x264-GRP", { languages: ["tr"] }],
    ["Heat (1995) 1080p BluRay Dual (TR-EN) x265", { languages: ["tr", "en"], multi }],
    ["Heat.1995.MULTi.1080p.BluRay.x264-GRP", { multi }],
    ["Heat.1995.MULTi.VFF.1080p.BluRay.x264-GRP", { languages: ["fr"], multi }],
    ["Heat.1995.Dual.Audio.1080p.BluRay.x264-GRP", { multi }],
    ["[Group] Show - 12 (1080p) [Dual Audio]", { multi }],
    ["[Group] Show (BD 1080p) [Dual-Audio][Multi-Subs]", { multi }],
    ["Show.S01.1080p.BluRay.DualAudio.x265-GRP", { multi }],
    ["Heat.1995.DUBBED.1080p.BluRay.x264-GRP", { dubbed }],
  ])("%s", (title, expected) => {
    expect(readReleaseAudio(title)).toEqual({ ...UNMARKED, ...expected });
  });

  test.each([
    ["a plain release", "Heat.1995.1080p.WEB-DL.H.264-GRP"],
    ["a language in the title", "The.French.Dispatch.2021.1080p.BluRay.x264-GRP"],
    ["a language ending the title", "Johnny.English.2003.1080p.BluRay.x264-GRP"],
    ["a language in an episode title", "Show.S01E05.The.French.Connection.1080p.WEB.x264-GRP"],
    ["a word that is also a code", "Show.S01E05.Beat.It.1080p.WEB.x264-GRP"],
    ["a year in the title", "Blade.Runner.2049.2017.1080p.BluRay.x264-GRP"],
    ["subtitles behind the word", "Heat.1995.1080p.BluRay.x264.SUB.ITA.ENG-GRP"],
    ["subtitles in front of the word", "Heat.1995.1080p.BluRay.x264.ENG.SUBS-GRP"],
    ["Turkish subtitles", "Heat.1995.1080p.BluRay.TR.Altyazi.x264-GRP"],
    ["Turkish subtitles with accents", "Heat 1995 1080p BluRay Türkçe Altyazılı"],
    ["several subtitles", "Heat.1995.VOSTFR.1080p.BluRay.x264-GRP"],
    ["subtitles in several languages", "Show.S01E01.1080p.WEB.x264.Multi-Subs-GRP"],
    ["no year and no episode", "Some French Film 1080p"],
  ])("says nothing for %s", (_, title) => {
    expect(readReleaseAudio(title)).toEqual(UNMARKED);
  });
});
