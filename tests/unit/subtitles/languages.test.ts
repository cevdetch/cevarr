import { describe, expect, test } from "bun:test";
import { languageName, toLanguageCode } from "../../../src/core/languages";
import {
  isSubtitleLanguage,
  meetsWish,
  SUBTITLE_LANGUAGES,
} from "../../../src/modules/subtitles/languages";

describe("subtitle languages", () => {
  test("supports the two letter codes and the regional ones", () => {
    expect(SUBTITLE_LANGUAGES.length).toBeGreaterThan(180);
    expect(languageName("de")).toBe("German");
    expect(languageName("pt-br")).toBe("Portuguese (Brazil)");
    expect(isSubtitleLanguage("zh-tw")).toBeTrue();
    expect(isSubtitleLanguage("deu")).toBeFalse();
    expect(languageName("xx")).toBeNull();
  });

  test("offers Portuguese and Chinese only with a region", () => {
    const offered = SUBTITLE_LANGUAGES.map((language) => language.code);
    for (const code of ["pt-br", "pt-pt", "zh-cn", "zh-tw"]) {
      expect(offered).toContain(code);
      expect(isSubtitleLanguage(code)).toBeTrue();
    }
    for (const code of ["pt", "zh"]) {
      expect(offered).not.toContain(code);
      expect(isSubtitleLanguage(code)).toBeFalse();
    }
    expect(languageName("pt")).toBe("Portuguese");
  });

  test.each([
    ["en", "en"],
    ["ENG", "en"],
    ["ger", "de"],
    ["deu", "de"],
    ["cze", "cs"],
    ["en-US", "en"],
    ["pt-BR", "pt-br"],
    ["por", "pt"],
    ["zh-Hant-TW", "zh-tw"],
    ["zh-Hans", "zh-cn"],
    ["zh-Hant", "zh-tw"],
    ["zh-Hant-HK", "zh-tw"],
    ["zh-Hans-SG", "zh-cn"],
    ["zh", "zh"],
    ["zh-HK", "zh-hk"],
    ["und", null],
    ["en-forced", null],
    ["commentary", null],
  ])("reads %s as %s", (tag, code) => {
    expect(toLanguageCode(tag)).toBe(code);
  });

  test.each([
    ["en", "normal", "en", "normal", true],
    ["en", "sdh", "en", "normal", true],
    ["en", "forced", "en", "normal", false],
    ["en", "normal", "en", "sdh", false],
    ["en", "sdh", "en", "sdh", true],
    ["en", "normal", "en", "forced", false],
    ["en", "forced", "en", "forced", true],
    ["de", "normal", "en", "normal", false],
    ["pt-br", "normal", "pt-br", "normal", true],
    ["pt", "normal", "pt-br", "normal", true],
    ["pt-pt", "normal", "pt-br", "normal", false],
    ["zh-hk", "normal", "zh-tw", "normal", false],
    ["pt-br", "normal", "pt", "normal", true],
    [null, "normal", "en", "normal", false],
  ] as const)("%s %s against a wish for %s %s: %s", (...row) => {
    const [language, variant, wanted, wantedVariant, met] = row;
    expect(meetsWish({ language, variant }, { language: wanted, variant: wantedVariant })).toBe(
      met,
    );
  });
});
