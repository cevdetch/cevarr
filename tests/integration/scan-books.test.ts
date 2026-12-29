import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { LibraryModule } from "../../src/core/libraries";
import { mp3 } from "../fixtures/audio";
import { epub, mobi } from "../fixtures/book-files";
import { bookSources, TITLE } from "../fixtures/book-sources";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { scanInApp } from "../fixtures/scan";
import type { ScanInApp } from "../fixtures/scan";

const apps: LibraryApp[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Scan extends ScanInApp {
  readonly app: LibraryApp;
}

async function boot(module: LibraryModule, files: Readonly<Record<string, Uint8Array>>): Promise<Scan> {
  const app = await bootLibraryApp({ modules: ["books"], bookSources: bookSources() });
  apps.push(app);
  const scan = scanInApp(app, module, files);
  roots.push(scan.root);
  return { app, ...scan };
}

/** Confirms the sure ones of a new scan and returns the page after it. */
async function takeIn({ app, start, settled }: Scan): Promise<string> {
  const session = await start();
  await settled(session);
  await app.post(`${session}/confirm-sure`);
  const page = await settled(session);
  return page;
}

function stored(app: LibraryApp): unknown[] {
  return app.db
    .query(
      `SELECT i.module, b.title, b.language, m.relative_path, m.quality FROM media_files m
       JOIN items i ON i.id = m.item_id JOIN book_items f ON f.item_id = i.id JOIN books b ON b.id = f.book_id
       ORDER BY m.path`,
    )
    .values();
}

const part = (album: string, track: number): Uint8Array =>
  mp3({ frames: { TALB: album, TPE1: "Andy Weir", TRCK: String(track) } });

const BOOK = { title: TITLE, authors: ["Weir, Andy"], language: "en" };

describe("a scan for books", () => {
  test("adds the formats of an ebook as one book", async () => {
    const scan = await boot("ebooks", {
      "Andy Weir/Project Hail Mary (12)/Project Hail Mary - Andy Weir.epub": epub(BOOK),
      "Andy Weir/Project Hail Mary (12)/Project Hail Mary - Andy Weir.mobi": mobi(BOOK),
    });
    expect(await takeIn(scan)).toContain("1 confirmed");
    const folder = "Andy Weir/Project Hail Mary (12)/Project Hail Mary - Andy Weir";
    expect(stored(scan.app)).toEqual([
      ["ebooks", TITLE, "en", `${folder}.epub`, "EPUB Ebook"],
      ["ebooks", TITLE, "en", `${folder}.mobi`, "MOBI Ebook"],
    ]);
    expect(await scan.settled(await scan.start())).toContain("There is nothing new in this folder.");
  });

  test("goes by the names of folders and takes the language of the title", async () => {
    const scan = await boot("ebooks", {
      "Andy Weir/2015 - Artemis/artemis.epub": epub(),
      "Project Hail Mary - Andy Weir.epub": epub({ language: "de" }),
    });
    expect(await takeIn(scan)).toContain("2 confirmed");
    expect(stored(scan.app)).toEqual([
      ["ebooks", "Artemis", "en", "Andy Weir/2015 - Artemis/artemis.epub", "EPUB Ebook"],
      ["ebooks", "Der Astronaut", "de", "Project Hail Mary - Andy Weir.epub", "EPUB Ebook"],
    ]);
  });

  test("takes the discs of an audiobook together, and one book of a folder from the other", async () => {
    const scan = await boot("audiobooks", {
      "Andy Weir/Project Hail Mary/CD1/01.mp3": part("Project Hail Mary (Disc 1)", 1),
      "Andy Weir/Project Hail Mary/CD2/01.mp3": part("Project Hail Mary (Disc 2)", 1),
      "Loose/a1.mp3": part("Artemis", 1),
      "Loose/a2.mp3": part("Artemis", 2),
      "Loose/b.mp3": part("Unheard Of", 1),
    });
    const page = await takeIn(scan);
    expect(page).toContain("1 pending · 2 confirmed");
    expect(stored(scan.app).map((row) => (row as unknown[])[1])).toEqual([TITLE, TITLE, "Artemis", "Artemis"]);
  });

  test("finds a book added by hand before it asks elsewhere", async () => {
    const scan = await boot("ebooks", {
      "Ada Yazar/Ince Kitap.epub": epub({ title: "İnce Kitap", authors: ["Ada Yazar"], language: "tr" }),
    });
    const { app } = scan;
    const author = app.insert("authors", {
      provider: "manual",
      provider_id: "a",
      name: "Ada Yazar",
      sort_name: "Yazar, Ada",
      created_at: "2026-01-01",
    });
    const book = app.insert("books", {
      author_id: author,
      provider: "manual",
      provider_id: "b",
      title: "İnce Kitap",
      author_credit: "Ada Yazar",
      authors: JSON.stringify([{ name: "Ada Yazar", aliases: [] }]),
      language: "tr",
      created_at: "2026-01-01",
    });
    expect(await takeIn(scan)).toContain(`/books/${String(book)}`);
    expect(stored(app)).toEqual([["ebooks", "İnce Kitap", "tr", "Ada Yazar/Ince Kitap.epub", "EPUB Ebook"]]);
  });

  test("a second copy is one to look at and is refused", async () => {
    const scan = await boot("ebooks", { "a/one.epub": epub(BOOK) });
    await takeIn(scan);
    await Bun.write(`${scan.root}/b/two.epub`, epub(BOOK));
    const session = await scan.start();
    expect(await scan.settled(session)).not.toContain("sure match");
    const [{ id } = { id: 0 }] = scan.app.db
      .query<{ id: number }, []>("SELECT id FROM scan_results WHERE status = 'pending'")
      .all();
    await scan.app.post(`${session}/results/${String(id)}/confirm`);
    expect(stored(scan.app)).toHaveLength(1);
  });

  test("a file with DRM is kept without a quality", async () => {
    const scan = await boot("ebooks", { "Andy Weir/Artemis.epub": epub({ rights: true, encryption: ["x"] }) });
    expect(await takeIn(scan)).toContain("1 confirmed");
    expect(stored(scan.app).map((row) => (row as unknown[])[4])).toEqual([null]);
  });

  test("offers only the libraries that are on", async () => {
    const { app } = await boot("ebooks", {});
    const { html } = await app.get("/scan");
    expect(html).toContain('<option value="audiobooks">');
    expect(html).toContain("looks their titles up on Open Library");
    expect(html).not.toContain("TMDB");
    expect(html).not.toContain('<option value="music">');
  });
});
