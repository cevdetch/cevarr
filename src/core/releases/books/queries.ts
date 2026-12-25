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
  const full = plain(`${authors[0]?.name ?? ""} ${title}`);
  return [...new Set([full, title])];
}
