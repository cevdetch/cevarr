/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
import { BOOK_PROVIDER, bookProviderId } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFormat, BookRow, BooksRepository } from "../../core/books/repository";
import { coverUrl } from "../../core/metadata/open-library";
import { libraryFor } from "../../core/libraries";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryModule } from "../../core/libraries";
import type { BooksDeps } from "../../core/modules";

export const MODULE_OF: Readonly<Record<BookFormat, LibraryModule>> = {
  ebook: "ebooks",
  audiobook: "audiobooks",
};

/** A format to want; without a profile or folder it gets the library's usual one. */
export interface FormatChoice {
  readonly format: BookFormat;
  readonly qualityProfileId?: number | null;
  readonly rootFolderId?: number | null;
}

function profileFor(
  { releases }: BooksDeps,
  module: LibraryModule,
  asked: number | null | undefined,
): number | null {
  const profiles = releases.listQualityProfilesByMediaType(module);
  const usual = libraryFor(module).defaultQualityProfile.name;
  const profile =
    profiles.find(({ id }) => id === asked) ??
    profiles.find(({ name }) => name === usual) ??
    profiles[0];
  return profile?.id ?? null;
}

/** Adds the item of one format of a book. */
function addItem(
  context: BooksDeps,
  books: BooksRepository,
  { book, choice }: { readonly book: BookRow; readonly choice: FormatChoice },
): number {
  const { library, releases } = context;
  const module = MODULE_OF[choice.format];
  const folders = library.findRootFolders(module);
  const folder = folders.find(({ id }) => id === choice.rootFolderId) ?? folders[0];
  const { id } = library.upsertItem({
    module,
    type: libraryFor(module).itemType,
    title: book.title,
    sortTitle: book.title.toLowerCase(),
    year: book.firstPublished,
    overview: book.overview,
    posterPath: book.coverId === null ? "" : coverUrl(book.coverId),
    provider: BOOK_PROVIDER,
    providerId: bookProviderId(book.id, choice.format),
    monitor: true,
    rootFolderId: folder?.id ?? null,
    folderPath: "",
  });
  books.addFormat({ itemId: id, bookId: book.id, format: choice.format });
  releases.setItemQualityProfile(id, profileFor(context, module, choice.qualityProfileId));
  return id;
}

/** Adds the formats the book does not have yet. */
export function addItems(
  context: BooksDeps,
  books: BooksRepository,
  { book, formats }: { readonly book: BookRow; readonly formats: readonly FormatChoice[] },
): readonly number[] {
  const has = new Set(books.listFormats(book.id).map(({ format }) => format));
  return context.db.transaction((): number[] =>
    formats.flatMap((choice) => {
      if (has.has(choice.format)) {
        return [];
      }
      has.add(choice.format);
      return [addItem(context, books, { book, choice })];
    }),
  )();
}
