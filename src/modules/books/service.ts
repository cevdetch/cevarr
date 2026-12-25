/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
/* eslint-disable import/max-dependencies -- adding a book draws on the sources, the library, removal and search */
import { BOOK_SOURCE, createBooksRepository } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRow, BooksRepository } from "../../core/books/repository";
import type { BookSources } from "../../core/books/client";
import { titleKey } from "../../core/books/merge";
import { removeItem } from "../../core/library/removal";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { RemovedItem } from "../../core/library/removal";
import type { BooksDeps } from "../../core/modules";
import { searchAndGrab } from "../../core/search-and-grab";
import { createAuthors, sortNameOf } from "./follow";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { Authors } from "./follow";
import { resolveLanguage, titleIn } from "./language";
import { addItems, MODULE_OF } from "./library";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatChoice } from "./library";
import { createLookup } from "./lookup";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookPreview, Lookup } from "./lookup";
import { saveDetails } from "./refresh";
import { defaultLanguage } from "./settings";

/** The provider of an author or book typed in by hand. */
const MANUAL_SOURCE = "manual";

export interface AddBookInput {
  readonly providerId: string;
  /** "original" or a code; the default language when left out. */
  readonly language?: string;
  /** The title, for a language no edition is known in. */
  readonly title?: string;
  readonly formats: readonly FormatChoice[];
  readonly search: boolean;
}

export interface ManualBookInput {
  readonly title: string;
  readonly author: string;
  readonly language?: string;
  readonly formats: readonly FormatChoice[];
  readonly series?: { readonly name: string; readonly position: string | null } | null;
  readonly search: boolean;
}

export type AddResult =
  | { readonly ok: true; readonly bookId: number; readonly itemIds: readonly number[] }
  | { readonly ok: false; readonly reason: string };

export type LanguageResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface SearchOutcome {
  readonly grabbed: string | null;
  readonly reason: string;
}

export interface BooksService extends Lookup, Authors {
  readonly books: BooksRepository;
  readonly addBook: (input: AddBookInput) => Promise<AddResult>;
  readonly addManualBook: (input: ManualBookInput) => AddResult;
  readonly addFormat: (
    bookId: number,
    choice: FormatChoice,
    options: { readonly search: boolean },
  ) => AddResult;
  /** Through the usual removal, so it can be undone unless the files go too. */
  readonly removeFormat: (itemId: number, deleteFiles: boolean) => Promise<RemovedItem | null>;
  readonly setLanguage: (bookId: number, language: string, title?: string) => LanguageResult;
  readonly searchItem: (itemId: number) => Promise<SearchOutcome>;
  readonly refreshBook: (bookId: number) => Promise<void>;
  /** Resolves when nothing is being searched for in the background. */
  readonly settled: () => Promise<void>;
}

interface ServiceDeps {
  readonly context: BooksDeps;
  readonly books: BooksRepository;
  readonly lookup: Lookup;
  readonly searchLater: (itemIds: readonly number[]) => void;
}

async function searchItem(
  deps: Pick<ServiceDeps, "context" | "books">,
  itemId: number,
): Promise<SearchOutcome> {
  const { context, books } = deps;
  const item = context.library.findItemById(itemId);
  const format = books.findFormat(itemId);
  if (item === null || format === null) {
    return { grabbed: null, reason: "This book is no longer in the library." };
  }
  const result = await searchAndGrab(context, { module: MODULE_OF[format.format], item });
  return {
    grabbed: result.releaseTitle,
    reason: result.grabbed ? "" : result.message,
  };
}

interface Queue {
  readonly add: (task: () => Promise<void>) => void;
  readonly settled: () => Promise<void>;
}

/** Runs tasks one after the other, behind whatever asked for them. */
function createQueue(): Queue {
  let background: Promise<void> = Promise.resolve();
  return {
    add: (task) => {
      const before = background;
      background = (async (): Promise<void> => {
        await before;
        await task();
      })();
    },
    settled: async () => {
      await background;
    },
  };
}

async function searchInTurn(
  context: BooksDeps,
  books: BooksRepository,
  itemIds: readonly number[],
): Promise<void> {
  for (const itemId of itemIds) {
    try {
      // eslint-disable-next-line no-await-in-loop -- indexers are asked for one book at a time
      await searchItem({ context, books }, itemId);
    } catch (error) {
      context.logger.error("book search failed", {
        itemId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Reads the list of an added book's author, when it was never read. */
function createAuthorReader(
  context: BooksDeps,
  books: BooksRepository,
  authors: Authors,
): (result: AddResult) => void {
  const queue = createQueue();
  const unread = (authorId: number): boolean => {
    const author = books.findAuthor(authorId);
    return author?.provider === BOOK_SOURCE && author.refreshedAt === null;
  };
  return (result) => {
    const authorId = result.ok ? books.findBook(result.bookId)?.authorId : undefined;
    if (authorId === undefined || !unread(authorId)) {
      return;
    }
    queue.add(async () => {
      try {
        // An earlier turn may have read it.
        if (unread(authorId)) {
          await authors.refreshAuthor(authorId, false);
        }
      } catch (error) {
        context.logger.error("author catalogue not read", {
          authorId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };
}

function addFormats(
  deps: ServiceDeps,
  book: BookRow,
  { formats, search }: { readonly formats: readonly FormatChoice[]; readonly search: boolean },
): AddResult {
  const itemIds = addItems(deps.context, deps.books, { book, formats });
  if (itemIds.length === 0) {
    return { ok: false, reason: `"${book.title}" is already in the library.` };
  }
  if (search) {
    deps.searchLater(itemIds);
  }
  return { ok: true, bookId: book.id, itemIds };
}

function setLanguage(
  { books, context }: ServiceDeps,
  bookId: number,
  { language: wanted, typed }: { readonly language: string; readonly typed: string },
): LanguageResult {
  const book = books.findBook(bookId);
  if (book === null) {
    return { ok: false, reason: "This book no longer exists." };
  }
  const resolved = resolveLanguage(wanted, book.originalLanguage);
  if (!resolved.ok) {
    return resolved;
  }
  const { titles } = titleIn(book.titles, resolved.language, { typed, fallback: book.workTitle });
  context.db.transaction((): void => {
    books.updateBook(bookId, { titles });
    books.setLanguage(bookId, resolved.language);
  })();
  return { ok: true };
}

/** The book of a work of the source, saved with its author if it was not there. */
function saveBook(
  { books }: ServiceDeps,
  found: BookPreview,
  { language, typed }: { readonly language: string; readonly typed: string },
): BookRow | null {
  const [credit] = found.authors;
  if (credit === undefined) {
    return null;
  }
  // Other spellings are told apart by author only when there is one.
  const aliases = found.authors.length === 1 ? found.authorAliases : [];
  const author =
    books.findAuthorByProvider(BOOK_SOURCE, credit.id) ??
    books.addAuthor({
      provider: BOOK_SOURCE,
      providerId: credit.id,
      name: credit.name,
      sortName: sortNameOf(credit.name),
      aliases,
      otherIds: [],
      follow: "none",
    });
  const listed = books
    .listCatalogue(author.id)
    .find((row) => [row.providerId, ...row.otherIds].includes(found.providerId));
  const book = books.addBook({
    authorId: author.id,
    provider: BOOK_SOURCE,
    providerId: found.providerId,
    otherIds: [
      ...new Set([
        ...found.otherIds,
        ...(listed === undefined ? [] : [listed.providerId, ...listed.otherIds]),
      ]),
    ].filter((id) => id !== found.providerId),
    ...titleIn(found.titles, language, { typed, fallback: found.title }),
    workTitle: found.title,
    subtitle: found.subtitle,
    authorCredit: found.authors.map(({ name }) => name).join(", "),
    authors: found.authors.map(({ name }) => ({ name, aliases })),
    language,
    originalLanguage: found.originalLanguage,
    firstPublished: listed?.firstPublished ?? found.year,
    seriesName: found.series?.name ?? null,
    seriesPosition: found.series?.position ?? null,
    overview: found.description,
    coverId: found.coverId,
  });
  // Marks the details as read now.
  books.updateBook(book.id, {});
  return book;
}

async function addBook(deps: ServiceDeps, input: AddBookInput): Promise<AddResult> {
  const { books, context, lookup } = deps;
  const found = await lookup.previewBook(input.providerId);
  const known = books.findBookByProvider(BOOK_SOURCE, found.providerId);
  // A book that is had keeps its language; setLanguage changes it.
  if (known !== null && books.listFormats(known.id).length > 0) {
    return addFormats(deps, known, input);
  }
  const wanted = input.language ?? defaultLanguage(context.settings);
  const resolved = resolveLanguage(wanted, found.originalLanguage);
  if (!resolved.ok) {
    return resolved;
  }
  const { language } = resolved;
  const typed = input.title ?? "";
  if (known !== null) {
    saveDetails(context, books, { book: known, found });
    setLanguage(deps, known.id, { language, typed });
    return addFormats(deps, books.findBook(known.id) ?? known, input);
  }
  const book = saveBook(deps, found, { language, typed });
  return book === null
    ? { ok: false, reason: "Open Library names no author of this book. Add it by hand." }
    : addFormats(deps, book, input);
}

function addManualBook(deps: ServiceDeps, input: ManualBookInput): AddResult {
  const { books, context } = deps;
  const title = input.title.trim();
  const name = input.author.trim();
  if (titleKey(title) === "" || titleKey(name) === "") {
    return { ok: false, reason: "A title and an author are needed." };
  }
  const resolved = resolveLanguage(input.language ?? defaultLanguage(context.settings), null);
  if (!resolved.ok) {
    return resolved;
  }
  const { language } = resolved;
  const author =
    books
      .listAuthors()
      .find((row) => [row.name, ...row.aliases].some((n) => titleKey(n) === titleKey(name))) ??
    books.addAuthor({
      provider: MANUAL_SOURCE,
      providerId: crypto.randomUUID(),
      name,
      sortName: sortNameOf(name),
      aliases: [],
      otherIds: [],
      follow: "none",
    });
  const existing = books
    .listBooks()
    .find((row) => row.authorId === author.id && titleKey(row.title) === titleKey(title));
  // A removed book typed in again takes what is typed now.
  if (existing !== undefined && books.listFormats(existing.id).length === 0) {
    setLanguage(deps, existing.id, { language, typed: title });
    if (input.series) {
      const { name: seriesName, position: seriesPosition } = input.series;
      books.updateBook(existing.id, { seriesName, seriesPosition });
    }
  }
  const book =
    (existing === undefined ? null : books.findBook(existing.id)) ??
    books.addBook({
      authorId: author.id,
      provider: MANUAL_SOURCE,
      providerId: crypto.randomUUID(),
      otherIds: [],
      title,
      subtitle: "",
      titles: [{ title, language }],
      authorCredit: name,
      authors: [{ name, aliases: [] }],
      language,
      originalLanguage: null,
      firstPublished: null,
      seriesName: input.series?.name ?? null,
      seriesPosition: input.series?.position ?? null,
      overview: "",
      coverId: null,
    });
  return addFormats(deps, book, input);
}

function sourcesOf({ bookSources }: BooksDeps): BookSources {
  if (bookSources === undefined) {
    throw new Error("The book sources are not available");
  }
  return bookSources;
}

export function createBooksService(context: BooksDeps): BooksService {
  const books = createBooksRepository(context.db);

  const sources = (): BookSources => sourcesOf(context);
  const lookup = createLookup(sources, books);
  const searches = createQueue();
  const deps: ServiceDeps = {
    context,
    books,
    lookup,
    searchLater: (itemIds) => {
      searches.add(async () => {
        await searchInTurn(context, books, itemIds);
      });
    },
  };

  const authors = createAuthors({
    context,
    books,
    sources,
    addBook: async (input) => {
      const result = await addBook(deps, input);
      return result;
    },
  });
  const readAuthor = createAuthorReader(context, books, authors);

  async function add(input: AddBookInput): Promise<AddResult> {
    const result = await addBook(deps, input);
    readAuthor(result);
    return result;
  }

  return {
    books,
    ...lookup,
    ...authors,
    addBook: add,
    addManualBook: (input) => {
      const result = addManualBook(deps, input);
      readAuthor(result);
      return result;
    },
    addFormat: (bookId, choice, { search }) => {
      const book = books.findBook(bookId);
      return book === null
        ? { ok: false, reason: "This book no longer exists." }
        : addFormats(deps, book, { formats: [choice], search });
    },
    removeFormat: async (itemId, deleteFiles): Promise<RemovedItem | null> => {
      const format = books.findFormat(itemId);
      if (format === null) {
        return null;
      }
      const removed = await removeItem(context, {
        module: MODULE_OF[format.format],
        itemId,
        deleteFiles,
      });
      return removed;
    },
    setLanguage: (bookId, language, title = "") =>
      setLanguage(deps, bookId, { language, typed: title }),
    searchItem: async (itemId): Promise<SearchOutcome> => {
      const outcome = await searchItem(deps, itemId);
      return outcome;
    },
    refreshBook: async (bookId): Promise<void> => {
      const book = books.findBook(bookId);
      if (book === null || book.provider !== BOOK_SOURCE) {
        return;
      }
      const found = await lookup.previewBook(book.providerId);
      // The book may have changed while the source answered.
      const current = books.findBook(bookId);
      if (current !== null) {
        saveDetails(context, books, { book: current, found });
      }
    },
    settled: searches.settled,
  };
}
