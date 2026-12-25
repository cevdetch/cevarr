import type { Database } from "bun:sqlite";
import { languageMeets } from "../languages";
import { titleKey } from "./merge";
import type { BookTitle, MergedWork, WorkKind } from "./merge";

export const BOOK_SOURCE = "openlibrary";
/** The provider of a book's items, whose ids are Cevarr's own. */
export const BOOK_PROVIDER = "book";

export type BookFormat = "ebook" | "audiobook";
export type Follow = "none" | "new";

export function bookProviderId(bookId: number, format: BookFormat): string {
  return `${bookId}:${format}`;
}

export interface AuthorRow {
  readonly id: number;
  readonly provider: string;
  readonly providerId: string;
  readonly name: string;
  readonly sortName: string;
  readonly aliases: readonly string[];
  readonly otherIds: readonly string[];
  readonly follow: Follow;
  readonly refreshedAt: string | null;
}

export type AuthorInput = Omit<AuthorRow, "id" | "refreshedAt">;

export type CatalogueWork = Pick<
  MergedWork,
  "id" | "otherIds" | "title" | "firstPublished" | "languages" | "kind"
>;

export interface CatalogueRow {
  readonly providerId: string;
  readonly otherIds: readonly string[];
  readonly title: string;
  readonly firstPublished: number | null;
  readonly languages: readonly string[];
  readonly kind: WorkKind;
  /** The book, once it was added. */
  readonly bookId: number | null;
}

export interface BookAuthor {
  readonly name: string;
  readonly aliases: readonly string[];
}

export interface BookRow {
  readonly id: number;
  readonly authorId: number;
  readonly provider: string;
  readonly providerId: string;
  readonly otherIds: readonly string[];
  readonly title: string;
  /** The title of the work, in no particular language. */
  readonly workTitle: string;
  readonly subtitle: string;
  readonly titles: readonly BookTitle[];
  readonly authorCredit: string;
  readonly authors: readonly BookAuthor[];
  readonly language: string;
  readonly originalLanguage: string | null;
  readonly firstPublished: number | null;
  readonly seriesName: string | null;
  readonly seriesPosition: string | null;
  readonly overview: string;
  readonly coverId: number | null;
  readonly refreshedAt: string | null;
}

export type BookInput = Omit<BookRow, "id" | "refreshedAt" | "workTitle"> & {
  /** The title, when left out. */
  readonly workTitle?: string;
};

export interface FormatRow {
  readonly itemId: number;
  readonly bookId: number;
  readonly format: BookFormat;
}

/** What release titles are compared with. */
export interface StoredBookFacts {
  /** In the language of the book. */
  readonly titles: readonly string[];
  readonly subtitles: readonly string[];
  /** In other languages. */
  readonly otherTitles: readonly BookTitle[];
  readonly authors: readonly BookAuthor[];
  readonly series: { readonly name: string; readonly position: string | null } | null;
  readonly language: string;
  readonly englishTitle: string | null;
  readonly format: BookFormat;
  /** Other titles by the author. */
  readonly otherWorks: readonly string[];
}

export interface BooksRepository {
  readonly addAuthor: (input: AuthorInput) => AuthorRow;
  readonly findAuthor: (id: number) => AuthorRow | null;
  /** Also by one of the other records of the author. */
  readonly findAuthorByProvider: (provider: string, providerId: string) => AuthorRow | null;
  readonly listAuthors: () => readonly AuthorRow[];
  readonly updateAuthor: (id: number, changes: Partial<AuthorInput>) => void;
  /** The author and the catalogue; false while books of theirs are there. */
  readonly deleteAuthor: (id: number) => boolean;
  /** Replaces the catalogue and returns the ids of the works that are new in it. */
  readonly saveCatalogue: (authorId: number, works: readonly CatalogueWork[]) => readonly string[];
  readonly listCatalogue: (authorId: number) => readonly CatalogueRow[];
  readonly addBook: (input: BookInput) => BookRow;
  readonly findBook: (id: number) => BookRow | null;
  /** Also by one of the other records of the book. */
  readonly findBookByProvider: (provider: string, providerId: string) => BookRow | null;
  readonly listBooks: () => readonly BookRow[];
  /** What the source says now; the language of the book stays. */
  readonly updateBook: (id: number, changes: Partial<Omit<BookInput, "language">>) => void;
  /** False while the book has formats. */
  readonly deleteBook: (id: number) => boolean;
  /** Takes the title of an edition in that language, when one is known. */
  readonly setLanguage: (bookId: number, language: string) => void;
  readonly addFormat: (format: FormatRow) => void;
  readonly findFormat: (itemId: number) => FormatRow | null;
  readonly listFormats: (bookId: number) => readonly FormatRow[];
  /** Null when the item is no format of a book. */
  readonly bookFacts: (itemId: number) => StoredBookFacts | null;
}

interface AuthorDbRow {
  readonly id: number;
  readonly provider: string;
  readonly provider_id: string;
  readonly name: string;
  readonly sort_name: string;
  readonly aliases: string;
  readonly other_ids: string;
  readonly follow: string;
  readonly refreshed_at: string | null;
}

interface BookDbRow {
  readonly id: number;
  readonly author_id: number;
  readonly provider: string;
  readonly provider_id: string;
  readonly other_ids: string;
  readonly title: string;
  readonly subtitle: string;
  readonly titles: string;
  readonly author_credit: string;
  readonly authors: string;
  readonly language: string;
  readonly original_language: string | null;
  readonly first_published: number | null;
  readonly series_name: string | null;
  readonly series_position: string | null;
  readonly overview: string;
  readonly cover_id: number | null;
  readonly work_title: string;
  readonly refreshed_at: string | null;
}

const KINDS: readonly WorkKind[] = [
  "work",
  "box set",
  "collection",
  "study guide",
  "summary",
  "part",
];

function entries(json: string): unknown[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed : [];
}

function strings(json: string): string[] {
  return entries(json).filter((entry) => typeof entry === "string");
}

function isTitle(value: unknown): value is BookTitle {
  return (
    typeof value === "object" &&
    value !== null &&
    "title" in value &&
    typeof value.title === "string" &&
    "language" in value &&
    typeof value.language === "string"
  );
}

function isAuthor(value: unknown): value is BookAuthor {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "aliases" in value &&
    Array.isArray(value.aliases)
  );
}

function toAuthor(row: AuthorDbRow): AuthorRow {
  return {
    id: row.id,
    provider: row.provider,
    providerId: row.provider_id,
    name: row.name,
    sortName: row.sort_name,
    aliases: strings(row.aliases),
    otherIds: strings(row.other_ids),
    follow: row.follow === "new" ? "new" : "none",
    refreshedAt: row.refreshed_at,
  };
}

function toBook(row: BookDbRow): BookRow {
  return {
    id: row.id,
    authorId: row.author_id,
    provider: row.provider,
    providerId: row.provider_id,
    otherIds: strings(row.other_ids),
    title: row.title,
    workTitle: row.work_title,
    subtitle: row.subtitle,
    titles: entries(row.titles).filter((entry) => isTitle(entry)),
    authorCredit: row.author_credit,
    authors: entries(row.authors).filter((entry) => isAuthor(entry)),
    language: row.language,
    originalLanguage: row.original_language,
    firstPublished: row.first_published,
    seriesName: row.series_name,
    seriesPosition: row.series_position,
    overview: row.overview,
    coverId: row.cover_id,
    refreshedAt: row.refreshed_at,
  };
}

function toFormat(row: { item_id: number; book_id: number; format: string }): FormatRow {
  return {
    itemId: row.item_id,
    bookId: row.book_id,
    format: row.format === "audiobook" ? "audiobook" : "ebook",
  };
}

/** One of each title, by how they are compared; the first spelling stays. */
function distinct(titles: readonly string[]): string[] {
  const found = new Map<string, string>();
  for (const title of titles) {
    const key = titleKey(title);
    if (key !== "" && !found.has(key)) {
      found.set(key, title);
    }
  }
  return [...found.values()];
}

function values(book: BookInput): (string | number | null)[] {
  return [
    book.authorId,
    book.provider,
    book.providerId,
    JSON.stringify(book.otherIds),
    book.title,
    book.subtitle,
    JSON.stringify(book.titles),
    book.authorCredit,
    JSON.stringify(book.authors),
    book.language,
    book.originalLanguage,
    book.firstPublished,
    book.seriesName,
    book.seriesPosition,
    book.overview,
    book.coverId,
    book.workTitle ?? book.title,
  ];
}

const COLUMNS = `author_id, provider, provider_id, other_ids, title, subtitle, titles,
  author_credit, authors, language, original_language, first_published, series_name,
  series_position, overview, cover_id, work_title`;

/** The credit, with the other spellings known of the followed author. */
function withAliases(credit: BookAuthor, author: AuthorRow): BookAuthor {
  if (titleKey(credit.name) !== titleKey(author.name)) {
    return credit;
  }
  return { name: credit.name, aliases: [...new Set([...credit.aliases, ...author.aliases])] };
}

/** A row under its main id or one of its other ones. */
const BY_PROVIDER = `provider = ?1 AND (provider_id = ?2
  OR EXISTS (SELECT 1 FROM json_each(other_ids) WHERE value = ?2))
  ORDER BY provider_id = ?2 DESC, id LIMIT 1`;

export function createBooksRepository(db: Database): BooksRepository {
  function findAuthor(id: number): AuthorRow | null {
    const row = db.query<AuthorDbRow, [number]>("SELECT * FROM authors WHERE id = ?").get(id);
    return row === null ? null : toAuthor(row);
  }

  function findAuthorByProvider(provider: string, providerId: string): AuthorRow | null {
    const row = db
      .query<AuthorDbRow, [string, string]>(`SELECT * FROM authors WHERE ${BY_PROVIDER}`)
      .get(provider, providerId);
    return row === null ? null : toAuthor(row);
  }

  function findBook(id: number): BookRow | null {
    const row = db.query<BookDbRow, [number]>("SELECT * FROM books WHERE id = ?").get(id);
    return row === null ? null : toBook(row);
  }

  function findBookByProvider(provider: string, providerId: string): BookRow | null {
    const row = db
      .query<BookDbRow, [string, string]>(`SELECT * FROM books WHERE ${BY_PROVIDER}`)
      .get(provider, providerId);
    return row === null ? null : toBook(row);
  }

  function addAuthor(input: AuthorInput): AuthorRow {
    db.query(
      `INSERT INTO authors (provider, provider_id, name, sort_name, aliases, other_ids, follow,
                            created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.provider,
      input.providerId,
      input.name,
      input.sortName,
      JSON.stringify(input.aliases),
      JSON.stringify(input.otherIds),
      input.follow,
      new Date().toISOString(),
    );
    const author = findAuthorByProvider(input.provider, input.providerId);
    if (author === null) {
      throw new Error(`Author "${input.name}" was not saved`);
    }
    return author;
  }

  function updateAuthor(id: number, changes: Partial<AuthorInput>): void {
    const current = findAuthor(id);
    if (current === null) {
      return;
    }
    const next = { ...current, ...changes };
    db.query(
      `UPDATE authors SET provider = ?, provider_id = ?, name = ?, sort_name = ?, aliases = ?,
              other_ids = ?, follow = ? WHERE id = ?`,
    ).run(
      next.provider,
      next.providerId,
      next.name,
      next.sortName,
      JSON.stringify(next.aliases),
      JSON.stringify(next.otherIds),
      next.follow,
      id,
    );
  }

  function listCatalogue(authorId: number): readonly CatalogueRow[] {
    const books = db
      .query<BookDbRow, [string]>("SELECT * FROM books WHERE provider = ?")
      .all(BOOK_SOURCE)
      .map((row) => toBook(row));
    const bookIds = new Map(
      books.flatMap((book) =>
        [book.providerId, ...book.otherIds].map((key) => [key, book.id] as const),
      ),
    );
    return db
      .query<
        {
          provider_id: string;
          other_ids: string;
          title: string;
          first_published: number | null;
          languages: string;
          kind: string;
        },
        [number]
      >(
        `SELECT * FROM author_works WHERE author_id = ?
         ORDER BY first_published IS NULL, first_published DESC, title`,
      )
      .all(authorId)
      .map((row) => {
        const otherIds = strings(row.other_ids);
        const known = [row.provider_id, ...otherIds].find((key) => bookIds.has(key));
        return {
          providerId: row.provider_id,
          otherIds,
          title: row.title,
          firstPublished: row.first_published,
          languages: strings(row.languages),
          kind: KINDS.find((kind) => kind === row.kind) ?? "work",
          bookId: known === undefined ? null : (bookIds.get(known) ?? null),
        };
      });
  }

  function saveCatalogue(authorId: number, works: readonly CatalogueWork[]): readonly string[] {
    // Another record may have become the main one since, so every id counts as known.
    const known = new Set<string>();
    for (const row of listCatalogue(authorId)) {
      for (const key of [row.providerId, ...row.otherIds]) {
        known.add(key);
      }
    }
    db.transaction((): void => {
      db.query("DELETE FROM author_works WHERE author_id = ?").run(authorId);
      for (const work of works) {
        db.query(
          `INSERT OR IGNORE INTO author_works
             (author_id, provider_id, other_ids, title, first_published, languages, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          authorId,
          work.id,
          JSON.stringify(work.otherIds),
          work.title,
          work.firstPublished,
          JSON.stringify(work.languages),
          work.kind,
        );
      }
      db.query("UPDATE authors SET refreshed_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        authorId,
      );
    })();
    return works
      .filter((work) => ![work.id, ...work.otherIds].some((key) => known.has(key)))
      .map((work) => work.id);
  }

  function addBook(input: BookInput): BookRow {
    const marks = values(input)
      .map(() => "?")
      .join(", ");
    db.query(`INSERT INTO books (${COLUMNS}, created_at) VALUES (${marks}, ?)`).run(
      ...values(input),
      new Date().toISOString(),
    );
    const book = findBookByProvider(input.provider, input.providerId);
    if (book === null) {
      throw new Error(`Book "${input.title}" was not saved`);
    }
    return book;
  }

  function saveBook(id: number, book: BookInput): void {
    const assignments = COLUMNS.split(",")
      .map((column) => `${column.trim()} = ?`)
      .join(", ");
    db.query(`UPDATE books SET ${assignments}, refreshed_at = ? WHERE id = ?`).run(
      ...values(book),
      new Date().toISOString(),
      id,
    );
  }

  function findFormat(itemId: number): FormatRow | null {
    const row = db
      .query<{ item_id: number; book_id: number; format: string }, [number]>(
        "SELECT * FROM book_items WHERE item_id = ?",
      )
      .get(itemId);
    return row === null ? null : toFormat(row);
  }

  function setLanguage(bookId: number, language: string): void {
    const book = findBook(bookId);
    if (book === null) {
      return;
    }
    const title =
      book.titles.find((entry) => languageMeets(entry.language, language))?.title ?? book.workTitle;
    db.transaction((): void => {
      db.query("UPDATE books SET language = ?, title = ? WHERE id = ?").run(
        language,
        title,
        bookId,
      );
      db.query(
        `UPDATE items SET title = ?, sort_title = ?, updated_at = ?
         WHERE id IN (SELECT item_id FROM book_items WHERE book_id = ?)`,
      ).run(title, title.toLowerCase(), new Date().toISOString(), bookId);
    })();
  }

  function otherWorks(book: BookRow): string[] {
    const own = new Set(
      [book.title, ...book.titles.map((entry) => entry.title)].map((title) => titleKey(title)),
    );
    const ids = new Set([book.providerId, ...book.otherIds]);
    const catalogued = listCatalogue(book.authorId)
      .filter((row) => row.kind === "work" && row.bookId !== book.id && !ids.has(row.providerId))
      .map((row) => row.title);
    const added = db
      .query<{ title: string }, [number, number]>(
        "SELECT title FROM books WHERE author_id = ? AND id <> ?",
      )
      .all(book.authorId, book.id)
      .map((row) => row.title);
    return distinct([...added, ...catalogued]).filter((title) => !own.has(titleKey(title)));
  }

  function bookFacts(itemId: number): StoredBookFacts | null {
    const format = findFormat(itemId);
    const book = format === null ? null : findBook(format.bookId);
    const author = book === null ? null : findAuthor(book.authorId);
    if (format === null || book === null || author === null) {
      return null;
    }
    const inLanguage = (entry: BookTitle): boolean => languageMeets(entry.language, book.language);
    const tagged = book.titles.filter((entry) => inLanguage(entry)).map((entry) => entry.title);
    // The stored title leads, unless it is known to be in another language only.
    const isForeign =
      !tagged.some((title) => titleKey(title) === titleKey(book.title)) &&
      book.titles.some((entry) => titleKey(entry.title) === titleKey(book.title));
    const titles = distinct(isForeign && tagged.length > 0 ? tagged : [book.title, ...tagged]);
    const credited =
      book.authors.length > 0 ? book.authors : [{ name: author.name, aliases: [] as string[] }];
    return {
      titles,
      subtitles: book.subtitle === "" ? [] : [book.subtitle],
      otherTitles: book.titles.filter((entry) => !inLanguage(entry)),
      authors: credited.map((credit) => withAliases(credit, author)),
      series:
        book.seriesName === null ? null : { name: book.seriesName, position: book.seriesPosition },
      language: book.language,
      englishTitle:
        book.titles.find((entry) => entry.language === "en")?.title ??
        (book.originalLanguage === "en" ? book.title : null),
      format: format.format,
      otherWorks: otherWorks(book),
    };
  }

  return {
    addAuthor,
    findAuthor,
    findAuthorByProvider,
    updateAuthor,
    saveCatalogue,
    listCatalogue,
    addBook,
    findBook,
    findBookByProvider,
    setLanguage,
    findFormat,
    bookFacts,

    listAuthors: (): readonly AuthorRow[] =>
      db
        .query<AuthorDbRow, []>("SELECT * FROM authors ORDER BY sort_name COLLATE NOCASE, id")
        .all()
        .map((row) => toAuthor(row)),

    deleteAuthor: (id: number): boolean =>
      db
        .query(
          "DELETE FROM authors WHERE id = ? AND NOT EXISTS (SELECT 1 FROM books WHERE author_id = ?)",
        )
        .run(id, id).changes > 0,

    listBooks: (): readonly BookRow[] =>
      db
        .query<BookDbRow, []>("SELECT * FROM books ORDER BY title COLLATE NOCASE, id")
        .all()
        .map((row) => toBook(row)),

    updateBook: (id, changes): void => {
      const current = findBook(id);
      if (current !== null) {
        saveBook(id, { ...current, ...changes });
      }
    },

    deleteBook: (id: number): boolean =>
      db
        .query(
          "DELETE FROM books WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_items WHERE book_id = ?)",
        )
        .run(id, id).changes > 0,

    addFormat: ({ itemId, bookId, format }: FormatRow): void => {
      db.query("INSERT INTO book_items (item_id, book_id, format) VALUES (?, ?, ?)").run(
        itemId,
        bookId,
        format,
      );
    },

    listFormats: (bookId: number): readonly FormatRow[] =>
      db
        .query<{ item_id: number; book_id: number; format: string }, [number]>(
          "SELECT * FROM book_items WHERE book_id = ? ORDER BY format DESC",
        )
        .all(bookId)
        .map((row) => toFormat(row)),
  };
}
