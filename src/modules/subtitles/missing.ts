import { meetsWish } from "./languages";
import type { ExistingSubtitle, SubtitleWish } from "./types";

export interface MissingInput {
  /** The configured languages, in order of preference. */
  readonly wanted: readonly SubtitleWish[];
  /** One met wish is enough. */
  readonly onlyFirst: boolean;
  readonly existing: readonly ExistingSubtitle[];
}

export function missingLanguages({ wanted, onlyFirst, existing }: MissingInput): SubtitleWish[] {
  const missing = wanted.filter((wish) => !existing.some((found) => meetsWish(found, wish)));
  return onlyFirst && missing.length < wanted.length ? [] : missing;
}
