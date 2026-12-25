/* eslint-disable import/max-dependencies -- the test reaches into the services under test */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { createSettingsService } from "../../src/core";
import { betterFileOnDisk, BetterFilesError } from "../../src/core/import/worse-files";
import { ImportWaitsError } from "../../src/core/import/audio/album";
import { removeItem } from "../../src/core/library/removal";
import { createLogger } from "../../src/core/logging";
import type { ModuleContext } from "../../src/core/modules";
import { restoreRows } from "../../src/core/removed-rows";
import { takeSnapshot } from "../../src/core/undo";
import { connectModuleEvents, createEventBus } from "../../src/core/events";
import { audiobookshelfModule, stopAudiobookshelf } from "../../src/modules/audiobookshelf";
import { AUDIOBOOKSHELF_SETTINGS, SETTING_KEYS } from "../../src/modules/audiobookshelf/settings";
import { flac, m4a } from "../fixtures/audio";
import { epub, mobi, pdf } from "../fixtures/book-files";
import {
  AUTHOR,
  closeDatabases,
  FOLDER,
  JPEG,
  LONG,
  OWN,
  removal,
  setup,
  TITLE,
} from "../fixtures/book-library";
import type { Files } from "../fixtures/book-library";
import { discardLogLine } from "../fixtures/logs";

afterEach(closeDatabases);

describe("ebook import", () => {
  test("hardlinks the best format beside its metadata and cover", async () => {
    const t = await setup({ cover: JPEG });
    const { folder } = await t.importOf({
      "book.epub": epub(OWN),
      "book.pdf": pdf(),
      "info.nfo": new Uint8Array(1),
    });

    expect(t.onDisk()).toEqual([
      `${FOLDER}/${TITLE}.epub`,
      `${FOLDER}/cover.jpg`,
      `${FOLDER}/metadata.opf`,
    ]);
    expect(statSync(path.join(t.root, FOLDER, `${TITLE}.epub`)).ino).toBe(
      statSync(path.join(folder, "book.epub")).ino,
    );
    expect(t.rows().map((file) => file.quality)).toEqual(["EPUB Ebook"]);
    const opf = readFileSync(path.join(t.root, FOLDER, "metadata.opf"), "utf8");
    expect(Bun.XML.parse(opf)).toBeDefined();
    expect(opf).toContain('<dc:creator opf:role="aut">Sabahattin Ali</dc:creator>');
    expect(opf).toContain("A &quot;novel&quot; about &lt;Raif&gt; &amp; Maria.");
  });

  test("puts a series book in the folder of its series", async () => {
    const t = await setup({ series: { name: "Yapıtları", position: "2.5" } });
    await t.importOf({ "book.epub": epub() });

    expect(t.onDisk()).toContain(`${AUTHOR}/Yapıtları/02.5 - ${TITLE}/${TITLE}.epub`);
    const opf = readFileSync(
      path.join(t.root, AUTHOR, "Yapıtları", `02.5 - ${TITLE}`, "metadata.opf"),
      "utf8",
    );
    expect(opf).toContain('<meta name="calibre:series_index" content="2.5"/>');
  });

  test("takes a cover from the download when the source has none", async () => {
    const t = await setup();
    await t.importOf({ "book.epub": epub(), "front.jpg": JPEG });

    expect(t.onDisk()).toContain(`${FOLDER}/cover.jpg`);
  });

  test("takes this book out of several", async () => {
    const t = await setup();
    const { sourceFiles, folder } = await t.importOf({
      "Sabahattin Ali - Kuyucaklı Yusuf.epub": epub({ title: "Kuyucaklı Yusuf" }),
      "Sabahattin Ali - Kürk Mantolu Madonna.mobi": mobi(OWN),
    });

    expect(sourceFiles).toEqual([path.join(folder, "Sabahattin Ali - Kürk Mantolu Madonna.mobi")]);
  });

  test.each<readonly [string, Files, string]>([
    ["another title", { "a.epub": epub({ title: "Kuyucaklı Yusuf" }) }, "another book"],
    ["another author", { "a.mobi": mobi({ authors: ["Orhan Pamuk"] }) }, "another author"],
    ["another language", { "a.epub": epub({ language: "de" }) }, "German"],
    ["an encrypted EPUB", { "a.epub": epub({ encryption: ["urn:aes"] }) }, "DRM"],
    ["a rights file", { "a.epub": epub({ rights: true }) }, "DRM"],
    ["an encrypted MOBI", { "a.azw3": mobi({ encrypted: true }) }, "DRM"],
    ["an encrypted PDF", { "a.pdf": pdf({ encrypted: true }) }, "DRM"],
    ["a licence file", { "a.acsm": new Uint8Array(1) }, "DRM"],
    ["an archive", { "a.rar": new Uint8Array(1) }, "archive"],
    ["a program", { "a.epub": epub(), "setup.exe": new Uint8Array(1) }, "refused"],
    ["a broken file", { "a.epub": new Uint8Array(40) }, "damaged"],
    [
      "several other books",
      { "One.epub": epub({ title: "One" }), "Two.epub": epub({ title: "Two" }) },
      "several books",
    ],
  ])("waits with %s and leaves nothing behind", async (_case, files, reason) => {
    const t = await setup();

    const failure = t.importOf(files);
    await expect(failure).rejects.toThrow(reason);
    await expect(failure).rejects.toBeInstanceOf(ImportWaitsError);
    expect(readdirSync(t.root)).toEqual([]);
    expect(t.rows()).toEqual([]);
  });

  test("accepts a book whose fonts are only obfuscated", async () => {
    const t = await setup();
    await t.importOf({
      "a.epub": epub({ encryption: ["http://www.idpf.org/2008/embedding"] }),
    });

    expect(t.rows()).toHaveLength(1);
  });

  test("replaces a PDF with an EPUB, and goes back only when told to", async () => {
    const t = await setup();
    await t.importOf({ "a.pdf": pdf() });
    await t.importOf({ "b.epub": epub(OWN) });

    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.epub`, `${FOLDER}/metadata.opf`]);
    expect(betterFileOnDisk(t, t.item, "Sabahattin Ali Kürk Mantolu Madonna PDF")).not.toBeNull();
    await expect(t.importOf({ "c.pdf": pdf() })).rejects.toBeInstanceOf(BetterFilesError);
    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.epub`, `${FOLDER}/metadata.opf`]);
    await t.importOf({ "d.pdf": pdf() }, { replaceBetter: true });
    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.pdf`, `${FOLDER}/metadata.opf`].toSorted());
  });

  test("leaves the library as it was when placing fails", async () => {
    const t = await setup({ cover: JPEG });
    const { id, folder } = t.download({ "a.epub": epub() });
    mkdirSync(path.join(t.root, FOLDER, `${TITLE}.epub`, "in-the-way"), { recursive: true });

    await expect(t.pipeline.importDownload(id, { sourcePath: folder })).rejects.toThrow();
    expect(t.onDisk()).toEqual([]);
    expect(t.rows()).toEqual([]);
  });

  test("can be undone when its files stay", async () => {
    const t = await setup();
    await t.importOf({ "a.epub": epub() });
    const deps = removal(t);

    const removed = await removeItem(deps, {
      module: "ebooks",
      itemId: t.item.id,
      deleteFiles: false,
    });
    const snapshot = takeSnapshot(removed?.undoToken ?? "");
    if (snapshot?.kind !== "item") {
      throw new Error("no snapshot of the removed book");
    }
    restoreRows(t.db, snapshot.removed);

    expect(t.rows()).toHaveLength(1);
    expect(t.onDisk()).toHaveLength(2);
  });

  test("removes its folders when the files go", async () => {
    const t = await setup({ cover: JPEG });
    await t.importOf({ "a.epub": epub() });
    const deps = removal(t);

    const removed = await removeItem(deps, {
      module: "ebooks",
      itemId: t.item.id,
      deleteFiles: true,
    });

    expect(removed?.undoToken).toBeNull();
    expect(readdirSync(t.root)).toEqual([]);
    expect(existsSync(t.root)).toBe(true);
  });
});

describe("audiobook import", () => {
  const audiobook = { module: "audiobooks" } as const;

  test("keeps every file of the download as one folder, in order", async () => {
    const t = await setup(audiobook);
    const { folder } = await t.importOf({
      "CD 2/01 end.flac": flac(LONG),
      "CD 1/10 later.flac": flac({ seconds: 701 }),
      "CD 1/9 early.flac": flac({ seconds: 702, comments: ["TRACKNUMBER=9"] }),
    });

    expect(t.onDisk()).toEqual([
      `${FOLDER}/${TITLE} - 01.flac`,
      `${FOLDER}/${TITLE} - 02.flac`,
      `${FOLDER}/${TITLE} - 03.flac`,
      `${FOLDER}/metadata.opf`,
    ]);
    const inode = (name: string): number => statSync(path.join(folder, name)).ino;
    expect(
      [1, 2, 3].map((n) => statSync(path.join(t.root, FOLDER, `${TITLE} - 0${n}.flac`)).ino),
    ).toEqual([inode("CD 1/9 early.flac"), inode("CD 1/10 later.flac"), inode("CD 2/01 end.flac")]);
    expect(t.rows().map((file) => file.quality)).toEqual([
      "Unstated Audiobook",
      "Unstated Audiobook",
      "Unstated Audiobook",
    ]);
  });

  test.each<readonly [string, Files, string]>([
    ["a sample", { "book.m4b": m4a(700), "sample.m4b": m4a(30) }, "sample"],
    ["a missing part", { "01.flac": flac(LONG), "03.flac": flac(LONG) }, "missing"],
    [
      "different albums",
      {
        "a.flac": flac({ ...LONG, comments: ["ALBUM=One"] }),
        "b.flac": flac({ ...LONG, comments: ["ALBUM=Two"] }),
      },
      "album",
    ],
    ["too little audio", { "book.m4b": m4a(500) }, "10 minutes"],
  ])("waits with %s", async (_case, files, reason) => {
    const t = await setup(audiobook);

    await expect(t.importOf(files)).rejects.toThrow(reason);
    expect(readdirSync(t.root)).toEqual([]);
  });

  test("replaces a set of files as a whole", async () => {
    const t = await setup(audiobook);
    await t.importOf({ "01.flac": flac(LONG), "02.flac": flac(LONG) });
    await t.importOf({ "book.m4b": m4a(1400) });

    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.m4b`, `${FOLDER}/metadata.opf`]);
    expect(t.rows().map((file) => file.quality)).toEqual(["M4B Audiobook"]);

    const mp3s = { "01.mp3": flac(LONG), "02.mp3": flac(LONG) };
    await expect(t.importOf(mp3s)).rejects.toBeInstanceOf(BetterFilesError);
    await t.importOf(mp3s, { replaceBetter: true });
    expect(t.onDisk()).toEqual([
      `${FOLDER}/${TITLE} - 01.mp3`,
      `${FOLDER}/${TITLE} - 02.mp3`,
      `${FOLDER}/metadata.opf`,
    ]);
  });

  test("moves the folder when the series became known, leaving no old one", async () => {
    const t = await setup(audiobook);
    await t.importOf({ "book.m4b": m4a(700) });
    t.db.run("UPDATE books SET series_name = 'Set', series_position = '1'");
    await t.importOf({ "book.m4b": m4a(800) });

    expect(t.onDisk()).toEqual([
      `${AUTHOR}/Set/01 - ${TITLE}/${TITLE}.m4b`,
      `${AUTHOR}/Set/01 - ${TITLE}/metadata.opf`,
    ]);
    expect(existsSync(path.join(t.root, FOLDER))).toBe(false);
    rmSync(t.root, { recursive: true });
  });
});

interface FakeServer {
  readonly url: string;
  /** Ids of the libraries asked to scan. */
  readonly scanned: readonly string[];
  readonly stop: () => Promise<void>;
}

/** A server with one library per folder that notes which of them are asked to scan. */
function audiobookshelf(folders: Readonly<Record<string, string>>): FakeServer {
  const scanned: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request): Response {
      const { pathname } = new URL(request.url);
      if (pathname === "/status") {
        return Response.json({ app: "audiobookshelf", serverVersion: "3.0.1", isInit: true });
      }
      if (pathname === "/api/authorize") {
        return Response.json({ user: { type: "admin" } });
      }
      if (pathname === "/api/libraries") {
        return Response.json({
          libraries: Object.entries(folders).map(([id, fullPath]) => ({
            id,
            name: id,
            mediaType: "book",
            folders: [{ id: `${id}-folder`, fullPath }],
          })),
        });
      }
      scanned.push(pathname.split("/")[3] ?? "");
      return new Response("OK");
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    scanned,
    stop: async () => {
      await server.stop(true);
    },
  };
}

test("imports of both libraries reach Audiobookshelf", async () => {
  const bus = createEventBus();
  const ebooks = await setup({ publish: bus.publish });
  const audioBus = createEventBus();
  const audiobooks = await setup({ module: "audiobooks", publish: audioBus.publish });
  const server = audiobookshelf({ ebooks: ebooks.root, audiobooks: audiobooks.root });
  const connected = [
    { t: ebooks, events: bus },
    { t: audiobooks, events: audioBus },
  ].map(({ t, events }) => {
    const settings = createSettingsService(t.db, AUDIOBOOKSHELF_SETTINGS);
    settings.set(SETTING_KEYS.baseUrl, server.url);
    settings.set(SETTING_KEYS.apiKey, "header.payload.signature");
    const logger = createLogger({ level: "error", sink: discardLogLine });
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- the module reads nothing else
    const context = { db: t.db, logger, settings } as unknown as ModuleContext;
    connectModuleEvents({ bus: events, modules: [audiobookshelfModule], context });
    return t.db;
  });

  await ebooks.importOf({ "a.epub": epub() });
  await audiobooks.importOf({ "a.m4b": m4a(700) });
  const deadline = Date.now() + 10_000;
  while (server.scanned.length < 2 && Date.now() < deadline) {
    // eslint-disable-next-line eslint/no-await-in-loop -- polling
    await Bun.sleep(100);
  }
  for (const db of connected) {
    stopAudiobookshelf(db);
  }
  await server.stop();

  expect(server.scanned.toSorted()).toEqual(["audiobooks", "ebooks"]);
}, 15_000);
