/* eslint-disable import/max-dependencies -- the service is built from its parts */
/* eslint-disable typescript/prefer-readonly-parameter-types -- the app under test holds the SQLite handle */
import { afterEach, describe, expect, test } from "bun:test";

import {
  APP_SETTINGS,
  createImportPipeline,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
} from "../../src/core";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { GrabDecision, SettingsService } from "../../src/core";
import type { BookSources } from "../../src/core/books/client";
import { createBooksRepository } from "../../src/core/books/repository";
import type { Release } from "../../src/core/indexers/types";
import type { WorkEdition, WorkHit } from "../../src/core/metadata/open-library";
import { createBooksService } from "../../src/modules/books/service";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BooksService } from "../../src/modules/books/service";
import { BOOKS_SETTINGS, SETTING_KEYS } from "../../src/modules/books/settings";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { bootLibraryApp, undoPath } from "../fixtures/library-app";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryApp } from "../fixtures/library-app";

const AUTHOR = { id: "OL1A", name: "Sabahattin Ali" };
const TITLE = "Kürk Mantolu Madonna";

function hit(id: string, title: string, firstPublished = 1943): WorkHit {
  return {
    id,
    title,
    subtitle: "",
    authors: [AUTHOR],
    authorAliases: [],
    firstPublished,
    editionCount: 3,
    languages: ["tr", "en"],
    coverId: null,
  };
}

function edition(title: string, language: string): WorkEdition {
  return {
    id: `${language}-${title}`,
    title,
    subtitle: "",
    languages: [language],
    isbns: [],
    publishDate: null,
    coverId: null,
  };
}

interface Catalogue {
  works: readonly WorkHit[];
  original: string | null;
}

function sources(catalogue: Catalogue): BookSources {
  const find = (id: string): WorkHit | null => catalogue.works.find((w) => w.id === id) ?? null;
  return {
    openLibrary: {
      searchBooks: async () => [...catalogue.works],
      searchAuthors: async () => [],
      getWork: async (id) => ({
        id,
        title: find(id)?.title ?? "",
        subtitle: "",
        description: "A novel.",
        authorIds: [AUTHOR.id],
        coverId: null,
      }),
      findWork: async (id) => find(id),
      listEditions: async (id) =>
        id === "OL1W" ? [edition(TITLE, "tr"), edition("Madonna in a Fur Coat", "en")] : [],
      listAuthorWorks: async () => ({ works: [...catalogue.works], total: catalogue.works.length }),
    },
    inventaire: {
      workFacts: async () => ({
        originalLanguage: catalogue.original,
        seriesName: null,
        seriesPosition: null,
      }),
    },
  };
}

let open: LibraryApp | null = null;

afterEach(() => {
  open?.close();
  open = null;
});

interface Booted {
  readonly app: LibraryApp;
  readonly service: BooksService;
  readonly catalogue: Catalogue;
  readonly decision: GrabDecision;
  readonly settings: SettingsService;
}

async function boot(original: string | null = "tr"): Promise<Booted> {
  const app = await bootLibraryApp({ modules: ["books"] });
  open = app;
  const { db, library, downloads } = app;
  const settings = createSettingsService(db, [...APP_SETTINGS, ...BOOKS_SETTINGS]);
  const decision = testGrabDecision(db);
  const catalogue = { works: [hit("OL1W", TITLE)], original };
  const service = createBooksService({
    ...app,
    settings,
    logger: createLogger({ level: "error", sink: discardLogLine }),
    releases: createReleasesRepository(db),
    seenReleases: createSeenReleases(db),
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
    grabDecision: decision,
    bookSources: sources(catalogue),
  });
  return { app, service, catalogue, decision, settings };
}

const BOTH = [{ format: "ebook" }, { format: "audiobook" }] as const;

async function added(
  service: BooksService,
  input: { language?: string; title?: string } = {},
): Promise<readonly [number, number]> {
  const result = await service.addBook({
    providerId: "OL1W",
    formats: BOTH,
    search: false,
    ...input,
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  const [ebook = 0, audiobook = 0] = result.itemIds;
  return [ebook, audiobook];
}

function release(title: string, category: number, size = 5_000_000): Release {
  return {
    title,
    size,
    seeders: 10,
    peers: 10,
    publishDate: "2020-01-01T00:00:00Z",
    link: `magnet:?dn=${encodeURIComponent(title)}`,
    indexer: "books",
    categories: [category],
    category: null,
    leechers: 0,
    infohash: null,
    guid: null,
  };
}

const EPUB = release("Sabahattin Ali - Kurk Mantolu Madonna (EPUB)", 3030);
const PDF = release("Sabahattin Ali - Kurk Mantolu Madonna (PDF)", 7020);
const M4B = release("Sabahattin Ali - Kurk Mantolu Madonna [M4B]", 7020, 300_000_000);
const MP3 = release("Sabahattin Ali - Kurk Mantolu Madonna [MP3]", 3030, 300_000_000);

function addFile(app: LibraryApp, itemId: number, quality: string): void {
  app.db.run("DELETE FROM media_files WHERE item_id = ?", [itemId]);
  app.insert("media_files", {
    item_id: itemId,
    path: `/media/books/${String(itemId)}`,
    relative_path: "file",
    size: 1,
    quality,
    imported_at: "2020-01-01",
  });
}

describe("adding a book", () => {
  test("takes the original language and the title of its edition", async () => {
    const { app, service } = await boot();

    const preview = await service.previewBook("OL1W");
    const [ebook] = await added(service);
    const after = await service.previewBook("OL1W");

    expect(preview.originalLanguage).toBe("tr");
    expect(preview.languages.map(({ language }) => language).toSorted()).toEqual(["en", "tr"]);
    expect(app.library.findItemById(ebook)).toMatchObject({ module: "ebooks", title: TITLE });
    expect(after.addedFormats.toSorted()).toEqual(["audiobook", "ebook"]);
  });

  test("uses the default language when it is a fixed one", async () => {
    const { app, service, settings } = await boot();
    settings.set(SETTING_KEYS.defaultLanguage, "en");

    const [ebook] = await added(service);

    expect(app.library.findItemById(ebook)?.title).toBe("Madonna in a Fur Coat");
  });

  test("asks for a language when the original one is not known", async () => {
    const { app, service } = await boot(null);

    const refused = await service.addBook({ providerId: "OL1W", formats: BOTH, search: false });

    expect(refused.ok ? "" : refused.reason).toContain("not known");
    const [ebook] = await added(service, { language: "tr" });
    expect(app.library.findItemById(ebook)?.title).toBe(TITLE);
  });

  test("takes a typed title for a language without an edition", async () => {
    const { app, service } = await boot();

    const [ebook] = await added(service, { language: "de", title: "Die Madonna im Pelzmantel" });

    expect(app.library.findItemById(ebook)?.title).toBe("Die Madonna im Pelzmantel");
  });

  test("changes the title with the language, and takes a book typed in by hand", async () => {
    const { app, service } = await boot();
    const [ebook] = await added(service);
    const books = createBooksRepository(app.db);

    service.setLanguage(books.findFormat(ebook)?.bookId ?? 0, "en");
    const manual = service.addManualBook({
      title: "Lost Pages",
      author: "Sabahattin Ali",
      language: "tr",
      formats: BOTH,
      search: false,
    });

    expect(app.library.findItemById(ebook)?.title).toBe("Madonna in a Fur Coat");
    expect(manual).toMatchObject({ ok: true });
    expect(books.listAuthors()).toHaveLength(1);
  });

  test("one removed format can be brought back", async () => {
    const { app, service } = await boot();
    const [ebook, audiobook] = await added(service);
    const books = createBooksRepository(app.db);

    const deleted = await app.post(`/ebooks/${String(ebook)}/delete`);

    expect(app.library.findItemById(ebook)).toBeNull();
    expect(app.library.findItemById(audiobook)).not.toBeNull();
    await app.post(undoPath(deleted));
    expect(books.findFormat(ebook)?.format).toBe("ebook");
  });

  test("is reachable through the list pages", async () => {
    const { app, service } = await boot();
    const [ebook] = await added(service);

    const list = await app.get("/books");
    const other = await app.get("/audiobooks");
    const item = await app.get(`/ebooks/${String(ebook)}`);
    const edit = await app.get(`/ebooks/${String(ebook)}/edit`);

    expect(list.html).toContain(TITLE);
    expect(list.html).toContain("Sabahattin Ali");
    expect(list.html).not.toContain("/ebooks/add");
    expect(other.response.headers.get("location")).toBe("/books?format=audiobook");
    expect(item.response.headers.get("location")).toMatch(/^\/books\/\d+$/u);
    expect(edit.status).toBe(200);
  });
});

describe("releases of a wanted book", () => {
  test("go to their own format", async () => {
    const { service, decision } = await boot();
    const [ebook, audiobook] = await added(service);

    const text = decision.plan("ebooks", [M4B, EPUB]);
    const speech = decision.plan("audiobooks", [EPUB, M4B]);

    expect(text.grabs.map((grab) => [grab.target.itemId, grab.release.title])).toEqual([
      [ebook, EPUB.title],
    ]);
    expect(speech.grabs.map((grab) => [grab.target.itemId, grab.release.title])).toEqual([
      [audiobook, M4B.title],
    ]);
  });

  test("are held for a manual search when the title is unsure", async () => {
    const { service, decision } = await boot();
    const [ebook] = await added(service);
    const unsure = release("Sabahattin Ali Collection (12 books) epub", 7020);

    expect(decision.plan("ebooks", [unsure]).grabs).toEqual([]);
    expect(decision.rank(ebook, [unsure])[0]).toMatchObject({
      accepted: false,
      refusal: "unsureTitle",
    });
    expect(decision.rank(ebook, [unsure])[0]?.reason).not.toBe("");
  });

  test("say once that no format is stated", async () => {
    const { service, decision } = await boot();
    const [ebook] = await added(service);

    const [ranked] = decision.rank(ebook, [release(`${AUTHOR.name} - ${TITLE}`, 7020)]);

    expect(ranked?.reason).toBe("The format is not stated");
  });

  test("wait a day for a PDF, which an EPUB then replaces", async () => {
    const { app, service, decision } = await boot();
    const [ebook] = await added(service);

    expect(decision.plan("ebooks", [PDF])).toMatchObject({
      grabs: [],
      held: [{ delayMinutes: 1440 }],
    });
    addFile(app, ebook, "PDF Ebook");
    expect(decision.plan("ebooks", [PDF]).grabs).toEqual([]);
    expect(decision.plan("ebooks", [EPUB]).grabs).toHaveLength(1);
    addFile(app, ebook, "EPUB Ebook");
    expect(decision.wantedTargets(ebook)).toEqual([]);
  });

  test("do not replace an audiobook once one of any format is there", async () => {
    const { app, service, decision } = await boot();
    const [, audiobook] = await added(service);

    addFile(app, audiobook, "M4B Audiobook");
    expect(decision.plan("audiobooks", [MP3]).grabs).toEqual([]);
    addFile(app, audiobook, "MP3 Audiobook");
    expect(decision.plan("audiobooks", [M4B]).grabs).toEqual([]);
  });
});

describe("following an author", () => {
  test("wants only the works that appear later", async () => {
    const year = new Date().getFullYear();
    const { app, service, catalogue } = await boot();
    const books = createBooksRepository(app.db);

    const followed = await service.addAuthor({ providerId: AUTHOR.id, follow: "new" });
    const authorId = followed.ok ? followed.authorId : 0;

    expect(books.listBooks()).toEqual([]);
    catalogue.works = [
      ...catalogue.works,
      hit("OL2W", "Yeni Roman", year),
      hit("OL3W", "Eski Roman", 1950),
    ];
    await service.refreshAuthor(authorId, false);
    await service.settled();

    expect(books.listBooks().map(({ title }) => title)).toEqual(["Yeni Roman"]);
  });
});
