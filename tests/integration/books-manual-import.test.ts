/* eslint-disable typescript/prefer-readonly-parameter-types -- the test app holds the SQLite handle */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createBooksRepository } from "../../src/core/books/repository";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { epub } from "../fixtures/book-files";
import { bookSources, TITLE } from "../fixtures/book-sources";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

let open: LibraryApp | null = null;
let folder = "";

afterEach(() => {
  open?.close();
  open = null;
  rmSync(folder, { recursive: true, force: true });
});

/** An ebook with a finished download that holds another title. */
async function bootHeld(): Promise<{
  readonly app: LibraryApp;
  readonly bookId: number;
  readonly itemId: number;
  readonly downloadId: number;
  readonly source: string;
}> {
  const app = await bootLibraryApp({ modules: ["books"], bookSources: bookSources({}) });
  open = app;
  folder = mkdtempSync(path.join(tmpdir(), "cevarr-books-manual-"));
  const source = path.join(folder, "download");
  const root = path.join(folder, "library");
  mkdirSync(source);
  mkdirSync(root);
  const file = epub({ title: "Something Else", authors: ["Someone Else"], language: "en" });
  writeFileSync(path.join(source, "book.epub"), file);
  app.library.addRootFolder("ebooks", root);
  const added = await app.post("/books/add/OL1W", [
    ["language", "en"],
    ["format", "ebook"],
  ]);
  const bookId = Number(added.headers.get("location")?.split("/").at(-1));
  const itemId = createBooksRepository(app.db).listFormats(bookId)[0]?.itemId ?? 0;
  const client = app.downloads.createDownloadClient({
    name: "client",
    type: "qbittorrent",
    baseUrl: "http://localhost",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const { id: downloadId } = app.downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: `Andy Weir - ${TITLE} <EPUB>`,
    clientId: "1",
    category: "ebooks",
    status: "completed",
    size: 1,
    savePath: source,
  });
  return { app, bookId, itemId, downloadId, source };
}

test("a finished download of a book leads to its import by hand", async () => {
  const { app, bookId, itemId, downloadId } = await bootHeld();

  const book = await app.get(`/books/${String(bookId)}`);
  const form = await app.get(`/ebooks/${String(itemId)}/import?download=${String(downloadId)}`);

  expect(book.html).toContain(`/ebooks/${String(itemId)}/import?download=${String(downloadId)}`);
  expect(form.status).toBe(200);
  expect(form.html).toContain(`href="/books/${String(bookId)}"`);
  expect(form.html).not.toContain("<EPUB>");
});

test("files that may be another book are imported once that is confirmed", async () => {
  const { app, bookId, itemId, downloadId, source } = await bootHeld();
  const answers = [
    ["downloadId", String(downloadId)],
    ["sourcePath", source],
  ] as const;
  const files = createMediaFilesRepository(app.db);

  const asked = await app.post(`/ebooks/${String(itemId)}/import`, answers);
  const question = await asked.text();

  expect(question).toContain('name="confirmed"');
  expect(question).toContain(`href="/books/${String(bookId)}"`);
  expect(files.findMediaFilesByItem(itemId)).toEqual([]);

  const done = await app.post(`/ebooks/${String(itemId)}/import`, [
    ...answers,
    ["confirmed", "on"],
  ]);
  const book = await app.get(`/books/${String(bookId)}`);

  expect(done.status).toBe(303);
  expect(files.findMediaFilesByItem(itemId)).toHaveLength(1);
  expect(book.html).toContain(".epub");
  expect(book.html).not.toContain("Import by hand");
});
