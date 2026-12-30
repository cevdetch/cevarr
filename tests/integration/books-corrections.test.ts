/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createBookCovers } from "../../src/core/books/covers";
import { createBooksRepository } from "../../src/core/books/repository";
import { listSnapshots, purgeSnapshot } from "../../src/core/undo";
import { SETTING_KEYS } from "../../src/modules/books/settings";
import { bookSources, hit, TITLE } from "../fixtures/book-sources";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { StubOptions } from "../fixtures/book-sources";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AppOptions, LibraryApp } from "../fixtures/library-app";

let open: LibraryApp | null = null;
const directories: string[] = [];

afterEach(() => {
  open?.close();
  open = null;
  // The undo store outlives each app.
  for (const { token } of listSnapshots()) {
    purgeSnapshot(token);
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function boot(
  stub: StubOptions = {},
  options: Pick<AppOptions, "auth" | "bookCovers"> = {},
): Promise<LibraryApp> {
  const app = await bootLibraryApp({
    modules: ["books"],
    bookSources: bookSources(stub),
    ...options,
  });
  open = app;
  app.library.addRootFolder("ebooks", "/media/ebooks");
  app.library.addRootFolder("audiobooks", "/media/audiobooks");
  return app;
}

/** Long enough for stubbed background reads. */
async function background(): Promise<void> {
  await Bun.sleep(20);
}

async function addBook(
  app: LibraryApp,
  { formats = ["ebook"], language = "en" }: { formats?: string[]; language?: string } = {},
): Promise<{ bookId: number; itemId: number; authorHref: string }> {
  const response = await app.post("/books/add/OL1W", [
    ["language", language],
    ...formats.map((format): [string, string] => ["format", format]),
  ]);
  await background();
  const books = createBooksRepository(app.db);
  const bookId = Number(response.headers.get("location")?.split("/").at(-1));
  const [format] = books.listFormats(bookId);
  const authorId = books.findBook(bookId)?.authorId ?? 0;
  return { bookId, itemId: format?.itemId ?? 0, authorHref: `/books/authors/${String(authorId)}` };
}

function count(html: string, part: string): number {
  return html.split(part).length - 1;
}

describe("removing an author", () => {
  test("waits while a removed format can still be undone", async () => {
    const app = await boot();
    const { itemId, authorHref } = await addBook(app);
    const removed = await app.post(`/ebooks/${String(itemId)}/delete`);

    const refused = await app.post(`${authorHref}/remove`);
    const undone = await app.post(undoPath(removed));

    expect(flashOf(refused)).toContain("can still be undone");
    expect(undone.status).toBe(303);
    expect(app.library.findItemById(itemId)).not.toBeNull();
  });

  test("works once nothing of theirs is left to undo", async () => {
    const app = await boot();
    const { itemId, authorHref } = await addBook(app);
    const removed = await app.post(`/ebooks/${String(itemId)}/delete`);
    purgeSnapshot(undoPath(removed).split("/").at(-1) ?? "");

    const response = await app.post(`${authorHref}/remove`);
    const page = await app.get(authorHref);

    expect(response.headers.get("location")).toBe("/books/authors");
    expect(flashOf(response)).toContain("Removed");
    expect(page.status).toBe(404);
    expect(createBooksRepository(app.db).listBooks()).toEqual([]);
  });

  test("speaks of books when a removed one cannot come back", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);
    const removed = await app.post(`/ebooks/${String(itemId)}/delete`);
    createBooksRepository(app.db).deleteBook(bookId);

    const response = await app.post(undoPath(removed));
    const html = await response.text();

    expect(response.status).toBe(410);
    expect(html).toContain('href="/books/add"');
    expect(html).not.toContain("album");
    expect(html).not.toContain("/music/add");
  });
});

describe("the language of a book", () => {
  test("takes the title of the work when no edition is known in it", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app, { language: "de" });
    const german = app.library.findItemById(itemId)?.title;

    await app.post(`/books/${String(bookId)}/language`, [
      ["language", "other"],
      ["otherLanguage", "fr"],
      ["title", ""],
    ]);

    expect(german).toBe("Der Astronaut");
    expect(app.library.findItemById(itemId)?.title).toBe(TITLE);
    expect(createBooksRepository(app.db).findBook(bookId)?.title).toBe(TITLE);
  });

  test("is the new one when a removed book is typed in again", async () => {
    const app = await boot();
    const typed = async (language: string): Promise<number> => {
      const response = await app.post("/books/add/manual", [
        ["title", "Lost Pages"],
        ["author", "Nobody"],
        ["language", language],
        ["format", "ebook"],
      ]);
      return Number(response.headers.get("location")?.split("/").at(-1));
    };
    const books = createBooksRepository(app.db);
    const bookId = await typed("en");
    await app.post(`/ebooks/${String(books.listFormats(bookId)[0]?.itemId)}/delete`);

    const again = await typed("de");

    expect(again).toBe(bookId);
    expect(books.findBook(bookId)?.language).toBe("de");
  });

  test("is offered with the original first, then the default, then by name", async () => {
    const app = await boot({
      editions: [
        ["Le Martien", "fr"],
        ["Proyecto", "es"],
      ],
    });
    app.settings.set(SETTING_KEYS.defaultLanguage, "es");

    const { html } = await app.get("/books/add/OL1W");
    const places = ["English (original): ", "Spanish: ", "French: ", "German: "].map((label) => html.indexOf(label));

    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(html).not.toContain("Original language:");
  });
});

describe("a book the source has several times", () => {
  test("keeps the earliest year and the other records when it is chosen", async () => {
    const works = [
      { ...hit("OL1W", TITLE), firstPublished: 2019 },
      { ...hit("OL8W", TITLE), firstPublished: 1943, editionCount: 1 },
      { ...hit("OL9W", "Artemis"), firstPublished: 1901 },
    ];
    const app = await boot({ works });

    const { html } = await app.get("/books/add/OL1W");
    await app.post("/books/add/OL1W", [
      ["language", "en"],
      ["format", "ebook"],
    ]);

    expect(html).toContain("1943");
    const [book] = createBooksRepository(app.db).listBooks();
    expect(book).toMatchObject({ providerId: "OL1W", firstPublished: 1943, otherIds: ["OL8W"] });
  });
});

describe("the page of an author", () => {
  test("lists their other books soon after one is added", async () => {
    const app = await boot();
    const { authorHref } = await addBook(app);

    const { html } = await app.get(authorHref);

    expect(html).toContain("Artemis");
    expect(html).not.toContain("has not been read");
  });

  test("says that the list is missing, and stays usable when it cannot be read", async () => {
    let failing = true;
    const app = await boot({ listFails: () => failing });
    const { authorHref } = await addBook(app);

    const missing = await app.get(authorHref);
    const refused = await app.post(`${authorHref}/refresh`);
    failing = false;
    await app.post(`${authorHref}/refresh`);
    const read = await app.get(authorHref);

    expect(missing.html).toContain(TITLE);
    expect(missing.html).toContain("has not been read");
    expect(missing.html).toContain("Read the list");
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toBe(authorHref);
    expect(flashOf(refused)).toContain("Open Library did not answer");
    expect(read.html).toContain("Artemis");
    expect(read.html).not.toContain("has not been read");
  });
});

describe("the pages", () => {
  test("show one button to add a book while there is none", async () => {
    const app = await boot();

    const { html } = await app.get("/books");

    expect(count(html, ' href="/books/add"')).toBe(1);
    expect(html).not.toContain("Title, author or series");
    expect(html).not.toContain('aria-label="Filter"');
  });

  test("list search results with study aids last and no column label", async () => {
    const app = await boot({
      works: [hit("OL3W", "Summary of Project Hail Mary"), hit("OL1W", TITLE)],
    });

    const { html } = await app.get("/books/add?query=hail");

    expect(html.indexOf('href="/books/add/OL1W"')).toBeLessThan(html.indexOf('href="/books/add/OL3W"'));
    expect(html).toContain('<td class="table__num table__actions" data-label="">');
    expect(html).not.toContain('button--primary" href="/books/add/OL');
  });

  test("name a few authors of a book with many", async () => {
    const authors = ["Ann", "Ben", "Cem", "Dan", "Eve"].map((name) => ({ id: name, name }));
    const app = await boot({ works: [{ ...hit("OL1W", TITLE), authors }] });

    const { html } = await app.get("/books/add?query=hail");

    expect(html).toContain("Ann, Ben, Cem, 2 more");
    expect(html).not.toContain("Eve");
  });

  test("say once that there is no download client", async () => {
    const app = await boot();
    const { bookId } = await addBook(app, { formats: ["ebook", "audiobook"] });

    const { html } = await app.get(`/books/${String(bookId)}`);

    expect(count(html, 'href="/settings?section=download-clients">Open download clients')).toBe(1);
  });

  test("name the book, not one format's library, above a search", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);

    const { html } = await app.get(`/ebooks/${String(itemId)}/search`);
    const crumbs = /<nav class="[^"]*crumb[\s\S]*?<\/nav>/u.exec(html)?.[0] ?? "";

    expect(crumbs).toContain('href="/books"');
    expect(crumbs).toContain(`href="/books/${String(bookId)}"`);
    expect(crumbs).not.toContain("Ebooks");
  });

  test("show a description as paragraphs of plain text", async () => {
    const app = await boot({ description: "*One* <b>.\r\n\r\n----------\r\n\r\nTwo." });
    const { bookId } = await addBook(app);

    const { html } = await app.get(`/books/${String(bookId)}`);

    expect(html).toContain('<p class="detail__overview">One &lt;b&gt;.</p>');
    expect(html).toContain('<p class="detail__overview">Two.</p>');
  });
});

const JPEG = new Uint8Array([255, 216, 255, 217]);

/** Covers whose source answers each id its own way. */
function covers(): ReturnType<typeof createBookCovers> {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-covers-"));
  directories.push(directory);
  const answers: Readonly<Record<string, () => Response>> = {
    "1": () => new Response(JPEG, { headers: { "content-type": "image/jpeg" } }),
    "2": () => new Response("none", { status: 404 }),
    "3": () =>
      new Response(new Uint8Array(6 * 1024 * 1024), {
        headers: { "content-type": "image/jpeg" },
      }),
    "4": () => new Response("<html>", { headers: { "content-type": "text/html" } }),
  };
  const fetch = async (input: unknown): Promise<Response> => {
    const id = /\/(?<id>\d+)-/u.exec(String(input))?.groups?.id ?? "";
    const response = await Promise.resolve(answers[id]?.() ?? new Response("", { status: 500 }));
    return response;
  };
  return createBookCovers({
    directory,
    userAgent: () => "test",
    fetch: fetch as typeof globalThis.fetch,
  });
}

describe("the cover route", () => {
  test("serves a cover, and a plain mark for any that cannot be had", async () => {
    const app = await boot({}, { bookCovers: covers() });

    const good = await app.get("/books/covers/1");
    const others = await Promise.all(
      ["2", "3", "4", "0", "abc", "..%2F1"].map(async (id) => {
        const page = await app.get(`/books/covers/${id}`);
        return page.response.headers.get("content-type");
      }),
    );

    expect(good.response.headers.get("content-type")).toBe("image/jpeg");
    expect(good.response.headers.get("cache-control")).toContain("private");
    expect(others).toEqual(others.map(() => "image/svg+xml"));
  });

  test("is where the cover of a format leads", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);
    app.db.run("UPDATE books SET cover_id = 7 WHERE id = ?", [bookId]);
    const held = await app.get(`/ebooks/${String(itemId)}/cover`);
    const none = await app.get("/ebooks/9999/cover");
    expect(held.response.headers.get("location")).toBe("/books/covers/7");
    expect(none.response.headers.get("location")).toBe("/books/covers/0");
  });

  test("and the removal of an author are closed to the signed out", async () => {
    const app = await boot({}, { auth: true, bookCovers: covers() });
    const author = createBooksRepository(app.db).addAuthor({
      provider: "manual",
      providerId: "one",
      name: "Nobody",
      sortName: "Nobody",
      aliases: [],
      otherIds: [],
      follow: "none",
    });

    const cover = await app.get("/books/covers/1");
    const removal = await app.post(`/books/authors/${String(author.id)}/remove`);

    expect(cover.status).not.toBe(200);
    expect(cover.response.headers.get("content-type") ?? "").not.toContain("image");
    expect(removal.status).not.toBe(200);
    expect(createBooksRepository(app.db).findAuthor(author.id)).not.toBeNull();
  });
});
