import { describe, expect, test } from "bun:test";
import { missingLanguages } from "../../../src/modules/subtitles/missing";
import type { SubtitleWish } from "../../../src/modules/subtitles/types";

const wanted: SubtitleWish[] = [
  { language: "en", variant: "normal" },
  { language: "de", variant: "sdh" },
  { language: "fr", variant: "forced" },
];

describe("missing languages", () => {
  test("is the configured list when nothing exists", () => {
    expect(missingLanguages({ wanted, onlyFirst: false, existing: [] })).toEqual(wanted);
    expect(missingLanguages({ wanted, onlyFirst: true, existing: [] })).toEqual(wanted);
  });

  test.each(["normal", "sdh", "forced"] as const)("drops a met %s wish", (variant) => {
    const wish = { language: "en", variant };
    expect(missingLanguages({ wanted: [wish], onlyFirst: false, existing: [wish] })).toEqual([]);
  });

  test("keeps the wishes nothing meets", () => {
    const existing = [
      { language: "en", variant: "sdh" },
      { language: "de", variant: "normal" },
      { language: "fr", variant: "normal" },
    ] as const;
    expect(missingLanguages({ wanted, onlyFirst: false, existing })).toEqual(wanted.slice(1));
  });

  test("with onlyFirst wants nothing once any entry is met", () => {
    const existing = [{ language: "fr", variant: "forced" }] as const;
    expect(missingLanguages({ wanted, onlyFirst: true, existing })).toEqual([]);
  });

  test("wants nothing without configured languages", () => {
    expect(missingLanguages({ wanted: [], onlyFirst: false, existing: [] })).toEqual([]);
  });
});
