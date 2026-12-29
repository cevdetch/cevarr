import type { BookSources } from "../../core/books/client";
import { BOOK_SOURCE, createBooksRepository } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFormat } from "../../core/books/repository";
import type { BooksDeps } from "../../core/modules";
import type { RequestHit, RequestSource, RequestTitle } from "../../core/requests/types";
import { createLookup } from "./lookup";

const WORK_ID = /^OL\d+W$/u;

function namesOf(authors: readonly { readonly name: string }[]): string {
  return authors.map(({ name }) => name).join(", ");
}

/** The two formats of a book are asked for apart. */
export function bookRequests(
  { db, bookSources }: Pick<BooksDeps, "db" | "bookSources">,
  format: BookFormat,
): RequestSource {
  const books = createBooksRepository(db);
  const sources = (): BookSources => {
    if (bookSources === undefined) {
      throw new Error("The book sources are not available");
    }
    return bookSources;
  };
  const { searchBooks } = createLookup(sources, books);
  return {
    hint: "The name of a book or of an author.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const hits = await searchBooks(query);
      return hits.map(({ providerId, title, subtitle, authors, year }) => ({
        providerId,
        title,
        year,
        detail: namesOf(authors),
        overview: subtitle,
      }));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      const work = WORK_ID.test(providerId) ? await sources().openLibrary.findWork(providerId, { urgent: true }) : null;
      return work === null
        ? null
        : { providerId, title: work.title, year: work.firstPublished, detail: namesOf(work.authors) };
    },
    itemId: (providerId): number | null => {
      const book = books.findBookByProvider(BOOK_SOURCE, providerId);
      const held = book === null ? undefined : books.listFormats(book.id).find((entry) => entry.format === format);
      return held?.itemId ?? null;
    },
  };
}
