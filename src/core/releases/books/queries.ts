import { decodeEntities } from "../music-tokens";
import type { BookFacts } from "./types";

// Indexers match words as written, so accents stay and punctuation goes.
function plain(value: string): string {
  return decodeEntities(value)
    .replaceAll(/[^\p{L}\p{M}\p{N}'’]+/gu, " ")
    .trim();
}

/** The searches for a book, the second for when the first finds nothing that matches. */
export function bookSearchQueries({ titles, authors }: BookFacts): string[] {
  const title = plain(titles[0] ?? "");
  if (title === "") {
    return [];
  }
  // Spellings of first names differ; the surname is what releases share.
  const surname =
    plain(authors[0]?.name ?? "")
      .split(" ")
      .at(-1) ?? "";
  const both = plain(`${surname} ${title}`);
  return [...new Set([both, title])];
}
