import { titleKey } from "../../../core/books/merge";
import type { BookRow } from "../../../core/books/repository";
import type { TitleMatch } from "../../../core/library/scan/match";
import { readAuthor } from "../../../core/releases/books/authors";
import type { BookAuthor } from "../../../core/releases/books/types";
import { readTitle } from "../../../core/releases/books/words";
import type { BookHit } from "../lookup";
import type { BooksService } from "../service";
import type { BookFiles, NamedBook } from "./names";

/** In front of the number of a book Cevarr has already. */
const OWN = "book:";

/** The number of a book of the library a match stands for; null for one of the source. */
export function ownBookId(providerId: string): number | null {
  return providerId.startsWith(OWN) ? Number(providerId.slice(OWN.length)) : null;
}

function isBy(people: readonly string[], authors: readonly BookAuthor[]): boolean {
  return people.some((name) => readAuthor(readTitle(name).words, authors).state === "full");
}

/** The title in front of a subtitle. */
function shortTitle(title: string): string {
  return title.split(/:|\s[-–—]\s/u)[0]?.trim() ?? title;
}

/** Several names in one tag; "Weir, Andy" is one. */
function firstPerson([credit = ""]: readonly string[]): string {
  return credit.split(/\s*[;/&]\s*|\s+and\s+|,\s+(?=\S+\s+\S)/u)[0]?.trim() ?? "";
}

/** A book of the library, added before or by hand. */
function ownMatch(books: readonly BookRow[], { title, people }: NamedBook): TitleMatch | null {
  const wanted = titleKey(title);
  const fitting = books.filter(
    (book) =>
      [book.title, book.workTitle, ...book.titles.map((other) => other.title)].some(
        (other) => titleKey(other) === wanted,
      ) && isBy(people, book.authors),
  );
  const [book, ...others] = fitting;
  return wanted === "" || book === undefined
    ? null
    : {
        providerId: `${OWN}${String(book.id)}`,
        title: book.title,
        year: book.firstPublished,
        by: book.authorCredit,
        sure: others.length === 0,
      };
}

function toMatch({ providerId, title, year, authors }: BookHit, sure: boolean): TitleMatch {
  return { providerId, title, year, by: authors.map(({ name }) => name).join(", "), sure };
}

function isHitBy(hit: BookHit, people: readonly string[]): boolean {
  return isBy(
    people,
    hit.authors.map(({ name }) => ({ name, aliases: [] })),
  );
}

async function hitsFor(service: BooksService, title: string, author: string): Promise<readonly BookHit[]> {
  const hits = author === "" ? [] : await service.findBooks({ title, author });
  return hits.length > 0 ? hits : service.findBooks({ title });
}

/** The best the source has for one reading of the names. */
async function sourceMatch(service: BooksService, { title, people }: NamedBook): Promise<TitleMatch | null> {
  const hits = await hitsFor(service, title, firstPerson(people));
  const wanted = titleKey(title);
  const named = hits.filter(
    (hit) => titleKey(hit.title) === wanted || titleKey(`${hit.title} ${hit.subtitle}`) === wanted,
  );
  const [work, ...others] = named.filter((hit) => hit.kind === "work" && isHitBy(hit, people));
  if (work !== undefined) {
    return toMatch(work, others.length === 0);
  }
  const short = shortTitle(title);
  if (titleKey(short) !== wanted && titleKey(short) !== "") {
    const shorter = await sourceMatch(service, { title: short, people });
    return shorter === null ? null : { ...shorter, sure: false };
  }
  const close = hits.find((hit) => isHitBy(hit, people)) ?? named[0];
  return close === undefined ? null : toMatch(close, false);
}

/** The book the files are most likely; null when there is none. */
export async function matchBook(service: BooksService, { names }: BookFiles): Promise<TitleMatch | null> {
  const books = service.books.listBooks();
  for (const named of names) {
    const own = ownMatch(books, named);
    if (own !== null) {
      return own;
    }
  }
  let best: TitleMatch | null = null;
  for (const named of names.filter(({ title }) => titleKey(title) !== "")) {
    // eslint-disable-next-line no-await-in-loop -- a sure match ends the search
    const found = await sourceMatch(service, named);
    if (found?.sure === true) {
      return found;
    }
    best ??= found;
  }
  return best;
}
