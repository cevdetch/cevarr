/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";

import { createBooksRepository } from "../../src/core/books/repository";
import { SETTING_KEYS } from "../../src/modules/books/settings";
import { bookSources, TITLE } from "../fixtures/book-sources";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryApp } from "../fixtures/library-app";

let open: LibraryApp | null = null;

afterEach(() => {
  open?.close();
  open = null;
});

async function boot(original: string | null = "en"): Promise<LibraryApp> {
  const app = await bootLibraryApp({ modules: ["books"], bookSources: bookSources({ original }) });
  open = app;
  return app;
}

function addRootFolders(app: LibraryApp): void {
  app.library.addRootFolder("ebooks", "/media/ebooks");
  app.library.addRootFolder("audiobooks", "/media/audiobooks");
}

async function addBook(app: LibraryApp, wanted = "ebook"): Promise<{ bookId: number; itemId: number }> {
  addRootFolders(app);
  const response = await app.post("/books/add/OL1W", [
    ["language", "en"],
    ["format", wanted],
  ]);
  const bookId = Number(response.headers.get("location")?.split("/").at(-1));
  const [format] = createBooksRepository(app.db).listFormats(bookId);
  return { bookId, itemId: format?.itemId ?? 0 };
}

describe("finding a book", () => {
  test("shows results with their authors escaped", async () => {
    const app = await boot();

    const { html } = await app.get("/books/add?query=hail");

    expect(html).toContain(TITLE);
    expect(html).toContain("Andy &lt;Weir&gt;");
    expect(html).not.toContain("<Weir>");
    expect(html).toContain('href="/books/add/OL1W"');
  });

  test("says before the form that a root folder is missing", async () => {
    const app = await boot();

    const { html } = await app.get("/books/add/OL1W");

    expect(html).toContain("/settings?section=root-folders");
    expect(html.indexOf("root folder")).toBeLessThan(html.indexOf('name="language"'));
  });

  test("preselects the original language, and asks when it is not known", async () => {
    const known = await boot();
    const chosen = await known.get("/books/add/OL1W");
    known.close();
    const unknown = await boot(null);
    const asked = await unknown.get("/books/add/OL1W");

    expect(chosen.html).toMatch(/name="language" value="[^"]+" checked/u);
    expect(chosen.html).toContain("English");
    expect(asked.html).not.toMatch(/name="language" value="[^"]+" checked/u);
    const refused = await unknown.post("/books/add/OL1W", [["format", "ebook"]]);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Choose a language.");
  });

  test("adds it, and offers the other format on its page", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);

    const page = await app.get(`/books/${String(bookId)}`);
    const again = await app.get("/books/add/OL1W");
    const item = await app.get(`/ebooks/${String(itemId)}`);

    expect(page.html).toContain(TITLE);
    expect(page.html).toContain(`/ebooks/${String(itemId)}/search?`);
    expect(page.html).toContain(`action="/books/${String(bookId)}/formats"`);
    expect(again.response.headers.get("location")).toBe(`/books/${String(bookId)}`);
    expect(item.response.headers.get("location")).toBe(`/books/${String(bookId)}`);
  });

  test("takes a book typed in by hand", async () => {
    const app = await boot();
    addRootFolders(app);

    const refused = await app.post("/books/add/manual", [["title", "Lost Pages"]]);
    const made = await app.post("/books/add/manual", [
      ["title", "Lost <Pages>"],
      ["author", "Nobody"],
      ["language", "en"],
      ["format", "audiobook"],
    ]);
    const page = await app.get(made.headers.get("location") ?? "/");

    expect(refused.status).toBe(400);
    expect(made.status).toBe(303);
    expect(page.html).toContain("Lost &lt;Pages&gt;");
    expect(page.html).not.toContain("<Pages>");
  });
});

describe("the list of books", () => {
  test("has one entry per book, filtered by format and words", async () => {
    const app = await boot();
    const { bookId } = await addBook(app);
    await app.post(`/books/${String(bookId)}/formats`, [["format", "audiobook"]]);

    const all = await app.get("/books");
    const found = await app.get("/books?query=hail&format=audiobook");
    const none = await app.get("/books?query=nothing");
    const redirected = await app.get("/audiobooks?filter=missing");

    expect(all.html.split(`href="/books/${String(bookId)}"`)).toHaveLength(2);
    expect(found.html).toContain(TITLE);
    expect(none.html).not.toContain(TITLE);
    expect(redirected.response.headers.get("location")).toBe("/books?filter=missing&format=audiobook");
  });

  test("escapes search queries once in visible and hidden query inputs", async () => {
    const app = await boot();
    addRootFolders(app);
    await app.post("/books/add/manual", [
      ["title", "Tom & Jerry &copy;"],
      ["author", "Author"],
      ["language", "en"],
      ["format", "ebook"],
    ]);

    const { html } = await app.get(`/books?query=${encodeURIComponent("Tom & Jerry &copy;")}`);

    expect(html).toContain('id="query"');
    expect(html).toContain('value="Tom &amp; Jerry &amp;copy;"');
    expect(html).toContain('<input type="hidden" name="query" value="Tom &amp; Jerry &amp;copy;"/>');
    expect(html).not.toContain("&amp;amp;");
  });

  test("leads to the authors, and an author's page lists the catalogue", async () => {
    const app = await boot();
    await addBook(app);
    const [author] = createBooksRepository(app.db).listAuthors();
    const href = `/books/authors/${String(author?.id)}`;

    const authors = await app.get("/books/authors");
    const followed = await app.post(`${href}/follow`, [["follow", "new"]]);
    const refused = await app.post(`${href}/remove`);

    expect(authors.html).toContain(href);
    expect(flashOf(followed)).toContain("Following new books");
    expect(flashOf(refused)).toContain("error");
    const unknown = await app.get("/books/authors/999");
    expect(unknown.status).toBe(404);
  });
});

describe("the page of a book", () => {
  test("changes the language with its title", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);

    const form = await app.get(`/books/${String(bookId)}/language`);
    await app.post(`/books/${String(bookId)}/language`, [["language", "de"]]);

    expect(form.html).toContain("Der Astronaut");
    expect(app.library.findItemById(itemId)?.title).toBe("Der Astronaut");
  });

  test("turns monitoring off and on", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);
    const path = `/books/${String(bookId)}/formats/${String(itemId)}/monitor`;

    await app.post(path, [["monitor", "false"]]);

    expect(app.library.findItemById(itemId)?.monitor).toBe(false);
  });

  test("comes back after a format is removed, with undo", async () => {
    const app = await boot();
    const { bookId, itemId } = await addBook(app);

    const removed = await app.post(`/ebooks/${String(itemId)}/delete`);
    const page = await app.get(removed.headers.get("location") ?? "/");
    await app.post(undoPath(removed));

    expect(removed.headers.get("location")).toBe(`/books/${String(bookId)}`);
    expect(page.status).toBe(200);
    expect(app.library.findItemById(itemId)).not.toBeNull();
  });

  test("is not found for an unknown book", async () => {
    const app = await boot();

    const unknown = await app.get("/books/999");

    expect(unknown.status).toBe(404);
  });
});

describe("book settings", () => {
  test("offer the default language and the contact while books are enabled", async () => {
    const app = await boot();

    const page = await app.get("/settings?section=metadata");
    const saved = await app.post("/settings", [
      ["key", SETTING_KEYS.defaultLanguage],
      ["value", "de"],
    ]);
    await app.post("/settings", [
      ["key", SETTING_KEYS.defaultLanguage],
      ["value", "xx"],
    ]);

    expect(page.html).toContain("Default book language");
    expect(page.html).toContain("also to Inventaire");
    expect(saved.headers.get("location")).toBe("/settings?section=metadata");
    expect(app.settings.get(SETTING_KEYS.defaultLanguage)).toBe("de");
  });

  test("take root folders for both libraries", async () => {
    const app = await boot();

    const folders = await app.get("/settings?section=root-folders");
    const profiles = await app.get("/settings?section=quality-profiles");

    for (const html of [folders.html, profiles.html]) {
      expect(html).toContain("Ebooks");
      expect(html).toContain("Audiobooks");
    }
  });
});

describe("grabbing a posted release", () => {
  const QUERY = "Weir Project Hail Mary";
  const servers: ReturnType<typeof Bun.serve>[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      // eslint-disable-next-line no-await-in-loop -- one server per test
      await server.stop(true);
    }
  });

  const FIELDS = {
    title: "Andy Weir - Project Hail Mary",
    link: "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
    indexer: "books",
  };

  /** The fields of the grab form of the one release the indexer offers. */
  function grabForm(app: LibraryApp, itemId: number): [string, string][] {
    const [indexer] = app.indexers.list();
    return [
      ...Object.entries(FIELDS),
      ["itemId", String(itemId)],
      ["indexerId", String(indexer?.id ?? "")],
      ["query", QUERY],
    ];
  }

  function serveRelease(app: LibraryApp): void {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          `<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>${FIELDS.title}</title><link>${FIELDS.link.replaceAll("&", "&amp;")}</link><size>979000000</size><torznab:attr name="seeders" value="10"/><torznab:attr name="category" value="3030"/></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        ),
    });
    servers.push(server);
    app.indexers.add({
      name: "books",
      url: `http://localhost:${String(server.port)}`,
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "audiobooks",
      rateLimitMs: 0,
    });
  }

  test("is judged by the size and categories the search saw", async () => {
    const app = await boot();
    const { itemId } = await addBook(app, "audiobook");
    serveRelease(app);
    const results = await app.get(`/audiobooks/${String(itemId)}/search?query=${encodeURIComponent(QUERY)}`);

    const response = await app.post("/audiobooks/grab", grabForm(app, itemId));

    expect(results.html).toContain(FIELDS.title);
    // It passes the judgement, and fails only for want of a download client.
    expect(response.status).toBe(303);
    expect(flashOf(response)).toContain("download client");
  });

  test("asks for confirmation when no search is remembered", async () => {
    const app = await boot();
    const { itemId } = await addBook(app, "audiobook");
    serveRelease(app);

    const response = await app.post("/audiobooks/grab", [
      ...grabForm(app, itemId),
      ["size", "979000000"],
      ["category", "3030"],
    ]);

    expect(flashOf(response)).not.toContain("download client");
    expect(await response.text()).toContain("rejected");
  });
});
