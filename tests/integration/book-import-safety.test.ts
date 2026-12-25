/* eslint-disable import/max-dependencies -- the test reaches into the services under test */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadService,
  createReleasesRepository,
  createSettingsService,
} from "../../src/core";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createLogger } from "../../src/core/logging";
import { matchBookRelease } from "../../src/core/releases/books";
import { importPages } from "../../src/ui/item-pages";
import { flac, m4a } from "../fixtures/audio";
import { epub, mobi, pdf } from "../fixtures/book-files";
import {
  AUTHOR,
  closeDatabases,
  FOLDER,
  JPEG,
  LONG,
  OWN,
  setup,
  TITLE,
} from "../fixtures/book-library";
import type { Files } from "../fixtures/book-library";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";

afterEach(closeDatabases);

const audiobook = { module: "audiobooks" } as const;
const EBOOK = `${FOLDER}/${TITLE}.epub`;

function put(root: string, name: string, content: string): void {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function read(root: string, name: string): string {
  return readFileSync(path.join(root, name), "utf8");
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function formPost(url: string, fields: Readonly<Record<string, string>>): Request {
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams(fields);
  return new Request(url, { method: "POST", headers, body });
}

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  try {
    await work();
  } catch {
    // Waiting is a fine answer to such a file.
  }
  return performance.now() - started;
}

describe("files that were in the library already", () => {
  test("a book file Cevarr did not write makes the import wait", async () => {
    const t = await setup({ cover: JPEG });
    put(t.root, EBOOK, "mine");

    await expect(t.importOf({ "a.epub": epub(OWN) })).rejects.toThrow(`${TITLE}.epub`);
    expect(read(t.root, EBOOK)).toBe("mine");
    expect(t.onDisk()).toEqual([EBOOK]);
  });

  test("another format of the book counts too", async () => {
    const t = await setup();
    put(t.root, `${FOLDER}/old scan.pdf`, "mine");

    await expect(t.importOf({ "a.epub": epub(OWN) })).rejects.toThrow("old scan.pdf");
  });

  test("a cover and metadata of the user's stay, also when the book is removed", async () => {
    const t = await setup({ cover: JPEG });
    put(t.root, `${FOLDER}/cover.png`, "my cover");
    put(t.root, `${FOLDER}/metadata.opf`, "my metadata");

    await t.importOf({ "a.epub": epub(OWN) });

    expect(t.onDisk()).toEqual([EBOOK, `${FOLDER}/cover.png`, `${FOLDER}/metadata.opf`]);
    expect(read(t.root, `${FOLDER}/metadata.opf`)).toBe("my metadata");
    await t.remove();
    expect(t.onDisk()).toEqual([`${FOLDER}/cover.png`, `${FOLDER}/metadata.opf`]);
  });

  test("a user's cover of the same name is not replaced or deleted", async () => {
    const t = await setup({ cover: JPEG });
    put(t.root, `${FOLDER}/cover.jpg`, "my cover");

    await t.importOf({ "a.epub": epub(OWN) });
    await t.importOf({ "b.epub": epub(OWN) });

    expect(read(t.root, `${FOLDER}/cover.jpg`)).toBe("my cover");
    await t.remove();
    expect(t.onDisk()).toEqual([`${FOLDER}/cover.jpg`]);
  });

  test("metadata the user edited is theirs from then on", async () => {
    const t = await setup();
    await t.importOf({ "a.epub": epub(OWN) });
    const file = `${FOLDER}/metadata.opf`;
    const edited = read(t.root, file).replace(AUTHOR, "S. Ali");
    put(t.root, file, edited);

    await t.importOf({ "b.epub": epub(OWN) });
    expect(read(t.root, file)).toBe(edited);
    await t.remove();
    expect(t.onDisk()).toEqual([file]);
  });

  test("its own sidecars are renewed and removed with the book", async () => {
    const t = await setup({ cover: JPEG });
    await t.importOf({ "a.epub": epub(OWN) });
    t.db.run("UPDATE books SET overview = 'New words'");
    await t.importOf({ "b.epub": epub(OWN) });

    expect(read(t.root, `${FOLDER}/metadata.opf`)).toContain("New words");
    await t.remove();
    expect(readdirSync(t.root)).toEqual([]);
  });
});

describe("hostile text", () => {
  const spaces = " ".repeat(200_000);
  const dots = ".".repeat(200_000);

  test.each<readonly [string, string]>([
    ["dots", `${dots}x`],
    ["spaces", `${spaces}x`],
    ["apostrophes", `${" +039 ".repeat(30_000)}x`],
  ])("a release title of %s is read quickly", async (_case, noise) => {
    const facts = { titles: [TITLE], authors: [{ name: AUTHOR, aliases: [] }] };
    const elapsed = await timed(async () => {
      await Promise.resolve();
      matchBookRelease(
        { title: `${AUTHOR} - ${noise}`, size: 1_000_000, categories: [7020] },
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- only these are read first
        { otherLanguageTitles: [], language: "tr", series: null, ...facts } as never,
      );
    });
    expect(elapsed).toBeLessThan(500);
  });

  test.each<readonly [string, Files]>([
    [
      "encryption entries",
      { "a.epub": epub({ ...OWN, encryption: ["<EncryptionMethod ".repeat(20_000)] }) },
    ],
    ["a title of dots", { "a.epub": epub({ ...OWN, title: `${dots}x` }) }],
    ["a title of spaces", { "a.epub": epub({ ...OWN, title: `a${spaces}x` }) }],
    ["a long author", { "a.epub": epub({ ...OWN, authors: ["Ali ".repeat(50_000)] }) }],
    ["many authors", { "a.mobi": mobi({ authors: Array.from({ length: 60_000 }, () => "x") }) }],
  ])("an ebook with %s is read quickly", async (_case, files) => {
    const t = await setup();
    const taken = await timed(async () => {
      await t.importOf(files);
    });
    expect(taken).toBeLessThan(1000);
  });

  test.each<readonly [string, string]>([
    ["spaces", `a${spaces}x`],
    ["brackets", `a${"( ".repeat(100_000)}x`],
    ["separators", `a${" -".repeat(100_000)}x`],
  ])("an album tag of %s is read quickly", async (_case, album) => {
    const t = await setup(audiobook);
    const files = { "a.flac": flac({ ...LONG, comments: [`ALBUM=${album}`, `ARTIST=${album}`] }) };
    const taken = await timed(async () => {
      await t.importOf(files);
    });
    expect(taken).toBeLessThan(1000);
  });

  test("an oversized encryption.xml is refused", async () => {
    const t = await setup();
    const encryption = ["x".repeat(300_000)];
    await expect(t.importOf({ "a.epub": epub({ ...OWN, encryption }) })).rejects.toThrow();
  });
});

const SERIES = { name: "Dune", position: "2" } as const;

describe("folders books could share", () => {
  test.each<readonly ["standalone" | "series"]>([["standalone"], ["series"]])(
    "a book named like a series imports when the %s book is first",
    async (first) => {
      const t = await setup();
      const alone = t.addItem({ title: "Dune", firstPublished: 1965 });
      const second = t.addItem({ title: "Messiah", series: SERIES, firstPublished: 1969 });
      const order = first === "standalone" ? [alone, second] : [second, alone];
      for (const item of order) {
        // eslint-disable-next-line eslint/no-await-in-loop -- one after the other
        await t.importOf({ "a.epub": epub() }, { item });
      }

      const books = t.onDisk().filter((name) => name.endsWith(".epub"));
      expect(books).toEqual(
        first === "standalone"
          ? [`${AUTHOR}/Dune/Dune.epub`, `${AUTHOR}/Messiah (1969)/Messiah.epub`]
          : [`${AUTHOR}/Dune (1965)/Dune.epub`, `${AUTHOR}/Dune/02 - Messiah/Messiah.epub`],
      );
    },
  );

  test("without a year it waits and says why", async () => {
    const t = await setup();
    await t.importOf(
      { "a.epub": epub() },
      { item: t.addItem({ title: "Messiah", series: SERIES }) },
    );
    const alone = t.addItem({ title: "Dune", firstPublished: null });

    await expect(t.importOf({ "a.epub": epub() }, { item: alone })).rejects.toThrow("year");
  });

  test("both formats of one book share a folder and leave each other alone", async () => {
    const t = await setup({ cover: JPEG });
    const listened = t.addItem({ title: TITLE, module: "audiobooks" });
    await t.importOf({ "a.epub": epub(OWN) });
    await t.importOf({ "a.m4b": m4a(700) }, { item: listened });
    const shared = [`${TITLE}.m4b`, "cover.jpg", "metadata.opf"].map((name) => `${FOLDER}/${name}`);
    expect(t.onDisk()).toEqual([EBOOK, ...shared].toSorted());

    await t.remove();
    expect(t.onDisk()).toEqual(shared.toSorted());
    await t.remove(listened);
    expect(readdirSync(t.root)).toEqual([]);
  });
});

describe("mixed audiobook downloads", () => {
  test("takes one format, the best", async () => {
    const t = await setup(audiobook);
    await t.importOf({ "MP3/01.mp3": flac(LONG), "MP3/02.mp3": flac(LONG), "M4B/b.m4b": m4a(700) });

    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.m4b`, `${FOLDER}/metadata.opf`]);
  });

  test("waits when the best format is not complete", async () => {
    const t = await setup(audiobook);
    const files = { "01.m4b": m4a(700), "03.m4b": m4a(700), "all.mp3": flac(LONG) };

    await expect(t.importOf(files)).rejects.toThrow("missing");
  });

  test("waits with several untagged folders", async () => {
    const t = await setup(audiobook);
    const files = { "One/a.mp3": flac(LONG), "Two/b.mp3": flac(LONG) };

    await expect(t.importOf(files)).rejects.toThrow("folders");
  });

  test.each<readonly [string, readonly [string, string], readonly string[]]>([
    ["disc folders", ["Book/CD1/a.mp3", "Book/Disc 2/b.mp3"], []],
    ["numbered folders", ["1/a.mp3", "2/b.mp3"], []],
    ["one album tag", ["One/a.mp3", "Two/b.mp3"], [`ALBUM=${TITLE}`]],
  ])("takes %s as one book", async (_case, [first, second], comments) => {
    const t = await setup(audiobook);
    // Files of one size would pass for copies of each other.
    const other = flac({ ...LONG, comments: [...comments, "GENRE=x"] });
    await t.importOf({ [first]: flac({ ...LONG, comments }), [second]: other });

    expect(t.rows()).toHaveLength(2);
  });
});

function tagged(...comments: readonly string[]): Files {
  return { "a.mp3": flac({ ...LONG, comments }) };
}

describe("audiobook tags", () => {
  test("waits when they name another book by another author, until confirmed", async () => {
    const t = await setup(audiobook);
    const files = tagged("ARTIST=Jane Doe", "ALBUM=Another Story");

    await expect(t.importOf(files)).rejects.toThrow("Jane Doe");
    await t.importOf(files, { confirmed: true });
    expect(t.rows()).toHaveLength(1);
  });

  test.each<readonly [string, readonly string[]]>([
    ["the author as composer", ["ARTIST=Jane Doe", `COMPOSER=${AUTHOR}`, "ALBUM=Else"]],
    ["the author on another album name", [`ALBUMARTIST=${AUTHOR}`, "ALBUM=Else"]],
  ])("asks about another album despite %s", async (_case, comments) => {
    const t = await setup(audiobook);

    await expect(t.importOf(tagged(...comments))).rejects.toThrow('"Else"');
    expect(t.rows()).toHaveLength(0);
  });

  test.each<readonly [string, readonly string[]]>([
    ["a narrator alone", ["ARTIST=Jane Doe"]],
    ["a narrator on the right album", ["ARTIST=Jane Doe", `ALBUM=${TITLE}`]],
    ["the author as composer", ["ARTIST=Jane Doe", `COMPOSER=${AUTHOR}`]],
    ["another script", ["ARTIST=Сабахаттин Али", "ALBUM=Мадонна в меховом манто"]],
  ])("takes %s", async (_case, comments) => {
    const t = await setup(audiobook);
    await t.importOf(tagged(...comments));

    expect(t.rows()).toHaveLength(1);
  });
});

describe("protected audio", () => {
  test.each(["drms", "aavd", "aavx"])("refuses %s under any ending", async (codec) => {
    const t = await setup(audiobook);
    for (const name of ["a.m4b", "a.m4a", "a.mp3"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one after the other
      await expect(t.importOf({ [name]: m4a(700, codec) }, { confirmed: true })).rejects.toThrow(
        "DRM",
      );
    }
    expect(readdirSync(t.root)).toEqual([]);
  });
});

describe("confirming by hand", () => {
  const other = epub({ title: "Another Story", authors: ["Jane Doe"], language: "tr" });

  test.each<readonly [string, Uint8Array]>([
    ["title", epub({ ...OWN, title: "Another Story" })],
    ["author", epub({ ...OWN, authors: ["Jane Doe"] })],
    ["language", epub({ ...OWN, language: "de" })],
  ])("imports despite another %s", async (_case, file) => {
    const t = await setup();
    await expect(t.importOf({ "a.epub": file })).rejects.toThrow();
    await t.importOf({ "a.epub": file }, { confirmed: true });

    expect(t.onDisk()).toContain(EBOOK);
  });

  test("never imports what is protected or a program", async () => {
    const t = await setup();
    const locked = { "a.epub": epub({ ...OWN, rights: true }) };
    const program = { "a.epub": epub(OWN), "run.exe": text("x") };

    await expect(t.importOf(locked, { confirmed: true })).rejects.toThrow("DRM");
    await expect(t.importOf(program, { confirmed: true })).rejects.toThrow("program");
  });

  test("an author in another script says nothing", async () => {
    const t = await setup();
    await t.importOf({ "a.epub": epub({ ...OWN, authors: ["Сабахаттин Али"] }) });

    expect(t.onDisk()).toContain(EBOOK);
  });

  test("the import page shows the reason and asks", async () => {
    const t = await setup();
    const settings = createSettingsService(t.db, APP_SETTINGS);
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const releases = createReleasesRepository(t.db);
    const { db, downloads, library } = t;
    const downloadsService = createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
      importPipeline: t.pipeline,
    });
    const app = importPages(
      {
        db,
        logger,
        settings,
        library,
        releases,
        downloads,
        downloadsService,
        grabDecision: testGrabDecision(db),
        indexers: createIndexerRegistry(db, logger, settings),
      },
      "ebooks",
    );
    const { id, folder } = t.download({ "a.epub": other });
    const post = async (extra: Readonly<Record<string, string>>): Promise<Response> => {
      const url = `http://localhost/ebooks/${String(t.item.id)}/import`;
      const request = formPost(url, { downloadId: String(id), sourcePath: folder, ...extra });
      const response = await app.handle(request);
      return response;
    };

    const question = await post({});
    const asked = await question.text();
    expect(asked).toContain('name="confirmed"');
    expect(asked).toContain("another author: Jane Doe");
    expect(t.onDisk()).toEqual([]);

    const done = await post({ asked: "1", confirmed: "on" });
    expect(done.status).toBe(303);
    expect(t.onDisk()).toContain(EBOOK);
  });
});

describe("books that say nothing about themselves", () => {
  const unfit = { releaseTitle: "some upload 1234" };

  test.each<readonly [string, Uint8Array, string]>([
    ["PDF", pdf(), "pdf"],
    ["EPUB without a readable OPF", epub({ opf: "<nothing" }), "epub"],
  ])("a %s whose name does not fit waits", async (_case, file, extension) => {
    const t = await setup();
    const files = { [`scan.${extension}`]: file };

    await expect(t.importOf(files, unfit)).rejects.toThrow("name");
    await t.importOf(files, { ...unfit, confirmed: true });
    expect(t.rows()).toHaveLength(1);
  });

  test("a PDF named after the book is taken", async () => {
    const t = await setup();
    await t.importOf({ [`${AUTHOR} - ${TITLE}.pdf`]: pdf() }, unfit);

    expect(t.rows()).toHaveLength(1);
  });
});

describe("downloads as they come", () => {
  test("names with path parts stay inside the root folder", async () => {
    const t = await setup({ series: { name: "../..", position: "1" } });
    t.db.run("UPDATE items SET title = '../../evil'");
    await t.importOf({ "a.epub": epub({ title: "../../evil" }) }, { confirmed: true });

    const books = t.onDisk().filter((name) => name.endsWith(".epub"));
    expect(books).toHaveLength(1);
    expect(books[0]?.split("/")).not.toContain("..");
    expect(readdirSync(path.dirname(t.root)).toSorted()).not.toContain("evil");
  });

  test("links in the download are not followed", async () => {
    const t = await setup();
    const { id, folder } = t.download({ "info.nfo": text("x") });
    const outside = path.join(t.root, "..", "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.epub"), epub(OWN));
    symlinkSync(path.join(outside, "secret.epub"), path.join(folder, "a.epub"));
    symlinkSync(outside, path.join(folder, "more"));

    await expect(t.pipeline.importDownload(id, { sourcePath: folder })).rejects.toThrow("no ebook");
    expect(readdirSync(t.root)).toEqual([]);
  });

  test("move mode leaves nothing behind", async () => {
    const t = await setup();
    const { id, folder } = t.download({ "a.epub": epub(OWN) });
    await t.pipeline.importDownload(id, { sourcePath: folder, mode: "move" });

    expect(existsSync(path.join(folder, "a.epub"))).toBe(false);
    expect(statSync(path.join(t.root, EBOOK)).nlink).toBe(1);
  });

  test.each([
    {
      extension: "azw3",
      module: "ebooks",
      file: mobi({ ...OWN, version: 8 }),
      format: "AZW3 Ebook",
    },
    { extension: "mobi", module: "ebooks", file: mobi(OWN), format: "MOBI Ebook" },
    { extension: "m4b", module: "audiobooks", file: m4a(700), format: "M4B Audiobook" },
  ] as const)("imports an $extension", async ({ extension, module, file, format }) => {
    const t = await setup({ module });
    await t.importOf({ [`a.${extension}`]: file });

    expect(t.onDisk()).toContain(`${FOLDER}/${TITLE}.${extension}`);
    expect(t.rows().map((row) => row.quality)).toEqual([format]);
  });
});
