import { describe, expect, test } from "bun:test";
import { findSidecars, sidecarName } from "../../../src/modules/subtitles/sidecars";

function find(name: string, videoName = "Movie (2020).mkv"): unknown {
  return findSidecars({ videoName, names: [videoName, name] })[0] ?? null;
}

describe("sidecar files", () => {
  test.each([
    ["Movie (2020).en.srt", "en", "normal"],
    ["movie (2020).GER.ASS", "de", "normal"],
    ["Movie (2020).cze.forced.ssa", "cs", "forced"],
    ["Movie (2020).foreign.en.vtt", "en", "forced"],
    ["Movie (2020).en.sdh.sub", "en", "sdh"],
    ["Movie (2020).cc.en.default.srt", "en", "sdh"],
    ["Movie (2020).hi.srt", "hi", "normal"],
    ["Movie (2020).en.hi.srt", "en", "sdh"],
    ["Movie (2020).hi.en.srt", "en", "sdh"],
    ["Movie (2020).hi.hi.srt", "hi", "sdh"],
    ["Movie (2020).pt-BR.srt", "pt-br", "normal"],
    ["Movie (2020).srt", null, "normal"],
    ["Movie (2020).full.srt", null, "normal"],
  ])("reads %s", (name, language, variant) => {
    expect(find(name)).toEqual({ name, language, variant });
  });

  test.each(["Movie (2020).en.nfo", "Movie (2020) Part 2.en.srt", "Other.en.srt"])(
    "ignores %s",
    (name) => {
      expect(find(name)).toBeNull();
    },
  );

  test("leaves a file to the video with the longer matching name", () => {
    const names = ["Show.mkv", "Show.2.mkv", "Show.2.en.srt", "Show.de.srt"];
    expect(findSidecars({ videoName: "Show.mkv", names }).map((found) => found.name)).toEqual([
      "Show.de.srt",
    ]);
    expect(findSidecars({ videoName: "Show.2.mkv", names }).map((found) => found.name)).toEqual([
      "Show.2.en.srt",
    ]);
  });

  test.each([
    ["en", "normal", "A.B.en.srt"],
    ["pt-br", "forced", "A.B.pt-br.forced.srt"],
    ["en", "sdh", "A.B.en.sdh.srt"],
  ] as const)("names a %s %s subtitle", (language, variant, expected) => {
    const name = sidecarName({ videoName: "A.B.mkv", language, variant });
    expect(name).toBe(expected);
    expect(find(name, "A.B.mkv")).toEqual({ name, language, variant });
  });
});
