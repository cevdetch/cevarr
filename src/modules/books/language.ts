import { languageMeets, languageName } from "../../core/languages";
import type { BookTitle } from "../../core/books/merge";
import { ORIGINAL_LANGUAGE } from "./settings";

export type Resolved =
  | { readonly ok: true; readonly language: string }
  | { readonly ok: false; readonly reason: string };

/** The language a book is wanted in, from "original" or a code. */
export function resolveLanguage(wanted: string, original: string | null): Resolved {
  if (wanted === ORIGINAL_LANGUAGE) {
    return original === null
      ? {
          ok: false,
          reason: "The original language of this book is not known. Choose a language.",
        }
      : { ok: true, language: original };
  }
  return languageName(wanted) === null
    ? { ok: false, reason: `"${wanted}" is not a language code.` }
    : { ok: true, language: wanted };
}

/** The title in that language; a typed one counts only when no edition gives one. */
export function titleIn(
  titles: readonly BookTitle[],
  language: string,
  { typed, fallback }: { readonly typed: string; readonly fallback: string },
): { readonly title: string; readonly titles: readonly BookTitle[] } {
  const known = titles.find((entry) => languageMeets(entry.language, language));
  if (known !== undefined) {
    return { title: known.title, titles };
  }
  const title = typed.trim();
  return title === ""
    ? { title: fallback, titles }
    : { title, titles: [{ title, language }, ...titles] };
}
