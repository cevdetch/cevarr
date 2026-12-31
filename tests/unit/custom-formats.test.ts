import { describe, expect, test } from "bun:test";
import { conditionMatches, formatMatches, parseRelease, scoreCustomFormats } from "../../src/core/releases";
import type { CustomFormatCondition, QualityProfileFormatScore } from "../../src/core/releases";

const parsed = parseRelease("The.Matrix.1999.2160p.BluRay.REMUX.HEVC.HDR10+.TrueHD-GROUP");

describe("custom format condition evaluation", () => {
  test("matches parsed fields case-insensitively", () => {
    expect(conditionMatches(parsed, { field: "source", operator: "is", value: "remux" })).toBe(true);
    expect(conditionMatches(parsed, { field: "codec", operator: "is", value: "HEVC" })).toBe(true);
    expect(conditionMatches(parsed, { field: "resolution", operator: "is", value: "2160p" })).toBe(true);
    expect(conditionMatches(parsed, { field: "hdr", operator: "is", value: "HDR10+" })).toBe(true);
    expect(conditionMatches(parsed, { field: "releaseGroup", operator: "is", value: "GROUP" })).toBe(true);
  });

  test("negated operators and null fields", () => {
    expect(conditionMatches(parsed, { field: "language", operator: "isNot", value: "German" })).toBe(true);
    expect(conditionMatches(parsed, { field: "language", operator: "is", value: "" })).toBe(true);
    expect(conditionMatches(parsed, { field: "language", operator: "contains", value: "en" })).toBe(false);
    expect(conditionMatches(parsed, { field: "language", operator: "notContains", value: "en" })).toBe(true);
    expect(conditionMatches(parsed, { field: "source", operator: "isNot", value: "BluRay" })).toBe(true);
  });

  test("boolean flags compare as true/false strings", () => {
    const proper = parseRelease("Movie.2024.1080p.WEB-DL.PROPER.x264-GROUP");
    expect(conditionMatches(proper, { field: "proper", operator: "is", value: "true" })).toBe(true);
    expect(conditionMatches(proper, { field: "repack", operator: "is", value: "true" })).toBe(false);
    expect(conditionMatches(proper, { field: "repack", operator: "is", value: "false" })).toBe(true);
  });

  test("title regex matches, invalid regex never matches", () => {
    expect(conditionMatches(parsed, { field: "title", operator: "matches", value: "matrix.*1999" })).toBe(true);
    expect(conditionMatches(parsed, { field: "title", operator: "matches", value: "[unclosed" })).toBe(false);
    expect(conditionMatches(parsed, { field: "title", operator: "contains", value: "MATRIX" })).toBe(true);
  });

  test("a format matches only when every condition holds; no conditions never matches", () => {
    const both: readonly CustomFormatCondition[] = [
      { field: "source", operator: "is", value: "REMUX" },
      { field: "codec", operator: "is", value: "HEVC" },
    ];
    expect(formatMatches(parsed, { conditions: both })).toBe(true);
    expect(
      formatMatches(parsed, {
        conditions: [...both, { field: "hdr", operator: "is", value: "Dolby Vision" }],
      }),
    ).toBe(false);
    expect(formatMatches(parsed, { conditions: [] })).toBe(false);
  });
});

describe("custom format scoring", () => {
  const scores: readonly QualityProfileFormatScore[] = [
    {
      formatId: 1,
      name: "REMUX",
      score: 100,
      conditions: [{ field: "source", operator: "is", value: "REMUX" }],
    },
    {
      formatId: 2,
      name: "HEVC",
      score: 10,
      conditions: [{ field: "codec", operator: "is", value: "HEVC" }],
    },
    {
      formatId: 3,
      name: "Dolby Vision",
      score: 50,
      conditions: [{ field: "hdr", operator: "is", value: "Dolby Vision" }],
    },
    {
      formatId: 4,
      name: "Disabled",
      score: 0,
      conditions: [{ field: "source", operator: "is", value: "REMUX" }],
    },
  ];

  test("sums matched positive scores and lists matched names", () => {
    const result = scoreCustomFormats(parsed, scores);
    expect(result.score).toBe(110);
    expect(result.matched).toEqual(["REMUX", "HEVC"]);
  });

  test("negative scores subtract", () => {
    const result = scoreCustomFormats(parsed, [
      {
        formatId: 5,
        name: "Bad source",
        score: -25,
        conditions: [{ field: "source", operator: "is", value: "REMUX" }],
      },
    ]);
    expect(result.score).toBe(-25);
  });

  test("no scores means zero", () => {
    expect(scoreCustomFormats(parsed, [])).toEqual({ score: 0, matched: [], refusedBy: null });
  });
});

const group = (value: string): CustomFormatCondition => ({
  field: "releaseGroup",
  operator: "matches",
  value: `^(${value})$`,
  optional: true,
});

const not = (value: string): CustomFormatCondition => ({ field: "title", operator: "notMatches", value });

const heard = (title: string, value: string, original: string | null): readonly boolean[] =>
  (["is", "isNot"] as const).map((operator) =>
    conditionMatches(parseRelease(title), { field: "audioLanguage", operator, value }, original),
  );

describe("optional conditions", () => {
  test("one of those on a field is enough, next to those that must hold", () => {
    const remux: CustomFormatCondition = { field: "source", operator: "is", value: "REMUX" };
    expect(formatMatches(parsed, { conditions: [remux, group("OTHER"), group("GROUP")] })).toBe(true);
    expect(formatMatches(parsed, { conditions: [remux, group("OTHER"), group("ANOTHER")] })).toBe(false);
    expect(formatMatches(parsed, { conditions: [{ ...remux, value: "WEB-DL" }, group("GROUP")] })).toBe(false);
  });

  test("each field needs one of its own", () => {
    const uhd: CustomFormatCondition = { field: "resolution", operator: "is", value: "2160p", optional: true };
    expect(formatMatches(parsed, { conditions: [uhd, group("GROUP")] })).toBe(true);
    expect(formatMatches(parsed, { conditions: [uhd, group("OTHER")] })).toBe(false);
  });
});

test("a negated pattern holds for what does not match, but not when it cannot be read", () => {
  expect(conditionMatches(parsed, not("hdtv"))).toBe(true);
  expect(conditionMatches(parsed, not("matrix"))).toBe(false);
  expect(conditionMatches(parsed, not("[unclosed"))).toBe(false);
});

describe("audio language conditions", () => {
  test.each([
    { title: "Film.2020.1080p.WEB-DL-A", value: "English", original: "en", expected: [true, false] },
    { title: "Film.2020.1080p.WEB-DL-A", value: "Original", original: "fr", expected: [true, false] },
    { title: "Film.2020.GERMAN.1080p.WEB-DL-A", value: "Original", original: "en", expected: [false, true] },
    { title: "Film.2020.GERMAN.1080p.WEB-DL-A", value: "German", original: "en", expected: [true, false] },
    { title: "Film.2020.MULTi.1080p.WEB-DL-A", value: "Original", original: "en", expected: [true, false] },
    // Neither can be said, so neither counts: a format that refuses must not go by a guess.
    { title: "Film.2020.1080p.WEB-DL-A", value: "English", original: null, expected: [false, false] },
    { title: "Film.2020.MULTi.1080p.WEB-DL-A", value: "French", original: "en", expected: [false, false] },
    { title: "Film.2020.1080p.WEB-DL-A", value: "Klingon", original: "en", expected: [false, false] },
  ])("$title, $value, of an original in $original", ({ title, value, original, expected }) => {
    expect(heard(title, value, original)).toEqual(expected);
  });
});
