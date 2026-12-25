import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { bookProviderId, createBooksRepository } from "../../src/core/books/repository";
import type {
  BookFormat,
  BookInput,
  BooksRepository,
  CatalogueWork,
} from "../../src/core/books/repository";
import { runMigrations } from "../../src/core/migrations";
import { removeRows, restoreRows } from "../../src/core/removed-rows";
import type { RemovedRows } from "../../src/core/removed-rows";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

interface Setup {
  readonly db: Database;
  readonly books: BooksRepository;
}

function setup(): Setup {
  const { db } = createTestDatabase("cevarr-books-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return { db, books: createBooksRepository(db) };
}

function addAuthor(books: BooksRepository): number {
  return books.addAuthor({
    provider: "openlibrary",
    providerId: "OL97057A",
    name: "Sabahattin Ali",
    sortName: "Ali, Sabahattin",
    aliases: ["Ali Sabahattin"],
    otherIds: ["OL2A"],
    follow: "none",
  }).id;
}

function madonna(authorId: number): BookInput {
  return {
    authorId,
    provider: "openlibrary",
    providerId: "OL24327596W",
    otherIds: ["OL1020029W"],
    title: "Kürk Mantolu Madonna",
    subtitle: "Roman",
    titles: [
      { title: "Kurk Mantolu Madonna", language: "tr" },
      { title: "Madonna in a Fur Coat", language: "en" },
    ],
    authorCredit: "Sabahattin Ali",
    authors: [{ name: "Sabahattin Ali", aliases: [] }],
    language: "tr",
    originalLanguage: "tr",
    firstPublished: 1943,
    seriesName: null,
    seriesPosition: null,
    overview: "",
    coverId: 10_848_013,
  };
}

function work(id: string, title: string, extra: Partial<CatalogueWork> = {}): CatalogueWork {
  return {
    id,
    otherIds: [],
    title,
    firstPublished: null,
    languages: ["tr"],
    kind: "work",
    ...extra,
  };
}

function addFormat({ db, books }: Setup, bookId: number, format: BookFormat): number {
  const type = format === "ebook" ? "ebook" : "audiobook";
  const { lastInsertRowid } = db
    .query(
      `INSERT INTO items (module, type, title, provider, provider_id, created_at, updated_at)
       VALUES (?, ?, 'Kürk Mantolu Madonna', 'book', ?, 't', 't')`,
    )
    .run(`${type}s`, type, bookProviderId(bookId, format));
  const itemId = Number(lastInsertRowid);
  books.addFormat({ itemId, bookId, format });
  return itemId;
}

function remove(db: Database, itemId: number): RemovedRows {
  const removed = removeRows(db, "items", itemId);
  if (removed === null) {
    throw new Error("nothing to remove");
  }
  return removed;
}

function itemTitles(db: Database): string[] {
  return db
    .query<{ title: string }, []>("SELECT title FROM items ORDER BY id")
    .all()
    .map((row) => row.title);
}

describe("books repository", () => {
  test("finds authors and books by any of their records", () => {
    const { books } = setup();
    const authorId = addAuthor(books);
    const book = books.addBook(madonna(authorId));

    expect(books.findAuthorByProvider("openlibrary", "OL2A")?.id).toBe(authorId);
    expect(books.findBookByProvider("openlibrary", "OL1020029W")?.id).toBe(book.id);
    expect(books.findBookByProvider("manual", "OL1020029W")).toBeNull();
    expect(books.findBook(book.id)).toEqual(book);
    expect(books.listBooks()).toEqual([book]);
  });

  test("replaces a catalogue and says which works are new", () => {
    const { books } = setup();
    const authorId = addAuthor(books);
    const bookId = books.addBook(madonna(authorId)).id;
    books.saveCatalogue(authorId, [work("OL1020029W", "Kürk Mantolu Madonna")]);

    const added = books.saveCatalogue(authorId, [
      // Another record of a known work became the main one.
      work("OL24327596W", "Kürk Mantolu Madonna", {
        otherIds: ["OL1020029W"],
        firstPublished: 1943,
      }),
      work("OL5W", "Sirça Köşk", { firstPublished: 1947 }),
    ]);

    expect(added).toEqual(["OL5W"]);
    expect(books.listCatalogue(authorId).map((row) => [row.title, row.bookId])).toEqual([
      ["Sirça Köşk", null],
      ["Kürk Mantolu Madonna", bookId],
    ]);
    expect(books.findAuthor(authorId)?.refreshedAt).not.toBeNull();
  });

  test("tells what release titles are compared with", () => {
    const { db, books } = setup();
    const authorId = addAuthor(books);
    const bookId = books.addBook(madonna(authorId)).id;
    books.addBook({ ...madonna(authorId), providerId: "OL9W", otherIds: [], title: "Değirmen" });
    books.saveCatalogue(authorId, [
      work("OL24327596W", "Kürk Mantolu Madonna"),
      work("OL5W", "Sirça Köşk"),
      work("OL6W", "Sabahattin Ali Seti", { kind: "box set" }),
    ]);
    const itemId = addFormat({ db, books }, bookId, "audiobook");

    expect(books.bookFacts(itemId)).toEqual({
      titles: ["Kürk Mantolu Madonna"],
      subtitles: ["Roman"],
      otherTitles: [{ title: "Madonna in a Fur Coat", language: "en" }],
      authors: [{ name: "Sabahattin Ali", aliases: ["Ali Sabahattin"] }],
      series: null,
      language: "tr",
      englishTitle: "Madonna in a Fur Coat",
      format: "audiobook",
      otherWorks: ["Değirmen", "Sirça Köşk"],
    });
    expect(books.bookFacts(999)).toBeNull();
  });

  test("takes the edition title of a new language, when one is known", () => {
    const { db, books } = setup();
    const bookId = books.addBook({ ...madonna(addAuthor(books)), seriesName: "A" }).id;
    const itemId = addFormat({ db, books }, bookId, "ebook");

    books.setLanguage(bookId, "en");

    expect(books.findBook(bookId)?.title).toBe("Madonna in a Fur Coat");
    expect(itemTitles(db)).toEqual(["Madonna in a Fur Coat"]);
    expect(books.bookFacts(itemId)?.titles).toEqual(["Madonna in a Fur Coat"]);
    expect(books.bookFacts(itemId)?.series).toEqual({ name: "A", position: null });

    books.setLanguage(bookId, "de");

    // No German edition is known, so the title of the work.
    expect(books.findBook(bookId)?.title).toBe("Kürk Mantolu Madonna");
    expect(books.findBook(bookId)?.language).toBe("de");
  });

  test("keeps the language when the source is read again", () => {
    const { books } = setup();
    const bookId = books.addBook(madonna(addAuthor(books))).id;

    books.updateBook(bookId, { overview: "Berlin, 1920s." });

    expect(books.findBook(bookId)).toMatchObject({ language: "tr", overview: "Berlin, 1920s." });
    expect(books.findBook(bookId)?.refreshedAt).not.toBeNull();
  });

  test("removes one format and brings it back", () => {
    const { db, books } = setup();
    const bookId = books.addBook(madonna(addAuthor(books))).id;
    const ebook = addFormat({ db, books }, bookId, "ebook");
    const audiobook = addFormat({ db, books }, bookId, "audiobook");
    const before = books.listFormats(bookId);

    const removed = remove(db, ebook);

    expect(books.listFormats(bookId).map((row) => row.itemId)).toEqual([audiobook]);
    expect(books.findBook(bookId)).not.toBeNull();
    expect(restoreRows(db, removed)).toEqual({ id: ebook });
    expect(books.listFormats(bookId)).toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("keeps a book and an author that are still in use", () => {
    const { db, books } = setup();
    const authorId = addAuthor(books);
    const bookId = books.addBook(madonna(authorId)).id;
    const itemId = addFormat({ db, books }, bookId, "ebook");

    expect(books.deleteBook(bookId)).toBe(false);
    expect(books.deleteAuthor(authorId)).toBe(false);

    const removed = remove(db, itemId);
    expect(books.deleteBook(bookId)).toBe(true);
    // Its book is gone, so there is nothing to come back to.
    expect(restoreRows(db, removed)).toEqual({ refused: "orphaned" });
    expect(books.deleteAuthor(authorId)).toBe(true);
    expect(books.listAuthors()).toEqual([]);
  });
});
