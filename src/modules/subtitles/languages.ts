import { languageMeets, LANGUAGES } from "../../core/languages";
import type { Language } from "../../core/languages";
import type { ExistingSubtitle, SubtitleWish } from "./types";

/** The provider takes these only with a region; untagged files still use them. */
const REGION_REQUIRED = new Set(["pt", "zh"]);

/** The languages that can be wanted. */
export const SUBTITLE_LANGUAGES: readonly Language[] = LANGUAGES.filter(
  ({ code }) => !REGION_REQUIRED.has(code),
);

export function isSubtitleLanguage(code: string): boolean {
  return SUBTITLE_LANGUAGES.some((language) => language.code === code);
}

export function meetsWish(existing: ExistingSubtitle, wish: SubtitleWish): boolean {
  if (existing.language === null || !languageMeets(existing.language, wish.language)) {
    return false;
  }
  return wish.variant === "normal"
    ? existing.variant !== "forced"
    : existing.variant === wish.variant;
}
