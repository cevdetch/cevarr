import type { BookAuthor } from "./types";
import { runsOf, span, wordsOf } from "./words";
import type { Word } from "./words";

// The given names or their initials standing on one side of the surname, or
// none when they do not begin with the first one.
function givenBeside(
  words: readonly Word[],
  { surname, step }: { readonly surname: number; readonly step: 1 | -1 },
  given: readonly string[],
): number[] {
  const initials = given.map((name) => name.slice(0, 1)).join("");
  const found: number[] = [];
  let first = false;
  for (let position = surname + step; ; position += step) {
    const word = words[position]?.text;
    if (word === undefined) {
      break;
    }
    const isFirst =
      word === given[0] ||
      word === given[0]?.slice(0, 1) ||
      (given.length > 1 && word === initials);
    const known = isFirst || given.some((name) => word === name || word === name.slice(0, 1));
    // A middle initial the catalogue does not have.
    if (!known && !/^\p{L}$/u.test(word)) {
      break;
    }
    first ||= isFirst;
    found.push(position);
  }
  return first ? found : [];
}

export interface AuthorReading {
  /** "partial" is the surname without a first name or initial. */
  readonly state: "full" | "partial" | "absent";
  readonly positions: readonly number[];
}

export function readAuthor(words: readonly Word[], authors: readonly BookAuthor[]): AuthorReading {
  const positions = new Set<number>();
  let partial = false;
  for (const name of authors.flatMap((author) => [author.name, ...author.aliases])) {
    const given = wordsOf(name);
    const surname = given.pop();
    if (surname === undefined) {
      continue;
    }
    if (given.length === 0) {
      for (const start of runsOf(words, [surname])) {
        positions.add(start);
      }
      continue;
    }
    let position = -1;
    for (const word of words) {
      position += 1;
      // "Ellison's" reads as one word.
      if (word.text !== surname && word.text !== `${surname}s`) {
        continue;
      }
      const beside = [
        ...givenBeside(words, { surname: position, step: -1 }, given),
        ...givenBeside(words, { surname: position, step: 1 }, given),
      ];
      partial = true;
      for (const found of beside.length > 0 ? [position, ...beside] : []) {
        positions.add(found);
      }
    }
  }
  if (positions.size > 0) {
    return { state: "full", positions: [...positions] };
  }
  return { state: partial ? "partial" : "absent", positions: span(0, 0) };
}
