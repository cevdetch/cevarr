import { BOOK_SOURCE } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRow, BooksRepository } from "../../core/books/repository";
import { coverUrl } from "../../core/metadata/open-library";
import { titleKey } from "../../core/books/merge";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookTitle } from "../../core/books/merge";
import type { BooksDeps } from "../../core/modules";
import type { BookPreview } from "./lookup";

function titleEntryKey({ title, language }: BookTitle): string {
  return `${language} ${titleKey(title)}`;
}

/** The titles now listed, and those known before that are no longer. */
function keptTitles(now: readonly BookTitle[], before: readonly BookTitle[]): readonly BookTitle[] {
  const listed = new Set(now.map((entry) => titleEntryKey(entry)));
  return [...now, ...before.filter((entry) => !listed.has(titleEntryKey(entry)))];
}

/** Stores what the source says now; nothing is lost because it says less. */
export function saveDetails(
  { library }: Pick<BooksDeps, "library">,
  books: BooksRepository,
  { book, found }: { readonly book: BookRow; readonly found: BookPreview },
): void {
  if (book.provider !== BOOK_SOURCE) {
    return;
  }
  const overview = found.description || book.overview;
  const coverId = found.coverId ?? book.coverId;
  const year = found.year ?? book.firstPublished;
  books.updateBook(book.id, {
    workTitle: found.title || book.workTitle,
    subtitle: found.subtitle || book.subtitle,
    titles: keptTitles(found.titles, book.titles),
    originalLanguage: found.originalLanguage ?? book.originalLanguage,
    firstPublished: year,
    seriesName: found.series?.name ?? book.seriesName,
    seriesPosition: found.series?.position ?? book.seriesPosition,
    overview,
    coverId,
  });
  for (const { itemId } of books.listFormats(book.id)) {
    const item = library.findItemById(itemId);
    if (item !== null) {
      library.upsertItem({
        ...item,
        year,
        overview,
        posterPath: coverId === null ? item.posterPath : coverUrl(coverId),
      });
    }
  }
}
