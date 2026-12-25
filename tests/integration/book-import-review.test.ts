import { afterEach, describe, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import path from "node:path";
import type { ImportFs } from "../../src/core";
import { ConfirmableImportError } from "../../src/core/import/audio/confirmable-import-error";
import { flac } from "../fixtures/audio";
import { epub, mobi } from "../fixtures/book-files";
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

afterEach(closeDatabases);

const audiobook = { module: "audiobooks" } as const;
const EBOOK = `${FOLDER}/${TITLE}.epub`;
const COVER = `${FOLDER}/cover.jpg`;
const OPF = `${FOLDER}/metadata.opf`;
const COPY = { mode: "copy" } as const;

function put(root: string, name: string, content: string | Readonly<Uint8Array>): void {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function read(root: string, name: string): string {
  return readFileSync(path.join(root, name), "utf8");
}

/** The real filesystem, with something done while a file is copied. */
function whileCopying(meanwhile: () => void): ImportFs {
  return {
    stat: statSync,
    copyFile: async (from, to) => {
      meanwhile();
      await copyFile(from, to);
    },
    link: linkSync,
    rename: renameSync,
    unlink: unlinkSync,
    rm: rmSync,
    mkdir: (folder, options) => {
      mkdirSync(folder, options);
    },
  };
}

/** A tagged audiobook file, long enough to be a whole book. */
function tagged(album: string, extra: readonly string[] = []): Uint8Array {
  return flac({ ...LONG, comments: [`ALBUM=${album}`, `ARTIST=${AUTHOR}`, ...extra] });
}

describe("files made while an import runs", () => {
  test("a cover written while the cover is fetched is kept", async () => {
    let root = "";
    const t = await setup({
      cover: JPEG,
      onCover: () => {
        put(root, COVER, "my cover");
      },
    });
    ({ root } = t);

    await t.importOf({ "a.epub": epub(OWN) });

    expect(read(t.root, COVER)).toBe("my cover");
  });

  test("metadata and a cover written during the copy are kept", async () => {
    let root = "";
    const fs = whileCopying(() => {
      put(root, OPF, "my metadata");
      put(root, COVER, "my cover");
    });
    const t = await setup({ cover: JPEG, fs });
    ({ root } = t);

    await t.importOf({ "a.epub": epub(OWN) }, COPY);

    expect(read(t.root, OPF)).toBe("my metadata");
    expect(read(t.root, COVER)).toBe("my cover");
    expect(t.onDisk()).toEqual([COVER, EBOOK, OPF].toSorted());
  });

  test.each([EBOOK, `${FOLDER}/scan.pdf`])(
    "a book written during the copy stops it: %s",
    async (name) => {
      let root = "";
      const fs = whileCopying(() => {
        put(root, name, "mine");
      });
      const t = await setup({ fs });
      ({ root } = t);

      await expect(t.importOf({ "a.epub": epub(OWN) }, COPY)).rejects.toThrow("not imported");

      expect(read(t.root, name)).toBe("mine");
      expect(t.onDisk()).toEqual([name]);
    },
  );

  test("an old cover the user replaced during the copy is not removed", async () => {
    let root = "";
    let isWriting = false;
    const fs = whileCopying(() => {
      if (isWriting) {
        put(root, COVER, "my cover");
      }
    });
    const t = await setup({ fs });
    ({ root } = t);
    await t.importOf({ "a.epub": epub(OWN), "cover.jpg": JPEG }, COPY);
    isWriting = true;
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10]);
    await t.importOf({ "b.epub": epub(OWN), "cover.png": png }, COPY);

    expect(read(t.root, COVER)).toBe("my cover");
  });

  test("a cover of the same size as Cevarr's is the user's", async () => {
    const t = await setup({ cover: JPEG });
    await t.importOf({ "a.epub": epub(OWN) });
    put(t.root, COVER, "mine!!");
    expect(statSync(path.join(t.root, COVER)).size).toBe(JPEG.length);

    await t.importOf({ "b.epub": epub(OWN) });
    await t.remove();

    expect(t.onDisk()).toEqual([COVER]);
  });
});

describe("an import cut off between files", () => {
  const files = { "01.flac": flac(LONG), "02.flac": flac({ seconds: 800 }) };
  const first = `${FOLDER}/${TITLE} - 01.flac`;

  /** The files are placed and the rows are not written, as after a crash. */
  async function cutOff(): ReturnType<typeof setup> {
    const t = await setup(audiobook);
    t.db.run(
      "CREATE TRIGGER cut BEFORE INSERT ON media_files BEGIN SELECT RAISE(ABORT, 'cut off'); END",
    );
    await expect(t.importOf(files, COPY)).rejects.toThrow("cut off");
    t.db.run("DROP TRIGGER cut");
    return t;
  }

  test("is finished by trying again", async () => {
    const t = await cutOff();
    await t.importOf(files, COPY);

    expect(t.rows()).toHaveLength(2);
    expect(t.onDisk()).toEqual([first, `${FOLDER}/${TITLE} - 02.flac`, OPF]);
  });

  test("still leaves a file the user put there", async () => {
    const t = await cutOff();
    rmSync(path.join(t.root, first));
    put(t.root, first, "mine");

    await expect(t.importOf(files, COPY)).rejects.toThrow("not imported");
    expect(read(t.root, first)).toBe("mine");
  });
});

describe("audio tags that name something else", () => {
  test.each([
    [TITLE, "Icimizdeki Seytan"],
    ["Dune", "Dune Messiah"],
  ])("%s does not take %s on the author alone", async (title, album) => {
    const t = await setup(audiobook);
    const item = title === TITLE ? t.item : t.addItem({ title });

    await expect(t.importOf({ "a.flac": tagged(album) }, { item })).rejects.toBeInstanceOf(
      ConfirmableImportError,
    );
    await t.importOf({ "a.flac": tagged(album) }, { item, confirmed: true });
  });

  test.each([
    `${TITLE} (Unabridged)`,
    `${TITLE} - Part 1`,
    `${TITLE}, Disc Two`,
    `Dune, Book 2 - ${TITLE}`,
    `${AUTHOR} - ${TITLE} [Audiobook]`,
  ])("takes the album %s", async (album) => {
    const t = await setup({ ...audiobook, series: { name: "Dune", position: "2" } });
    await t.importOf({ "a.flac": tagged(album) });
    expect(t.rows()).toHaveLength(1);
  });
});

function names(root: string, count: number): readonly string[] {
  return Array.from({ length: count }, (_value, index) =>
    read(root, `${FOLDER}/${TITLE} - 0${String(index + 1)}.flac`),
  );
}

describe("discs, copies and albums", () => {
  test.each([
    ["Disc One", "Disc Two", "Disc Three"],
    ["CD I", "CD II", "CD III"],
  ])("orders folders %s, %s, %s", async (one, two, three) => {
    const t = await setup(audiobook);
    const parts = [1, 2, 3].map((number) => flac({ seconds: 600 + number }));
    const [a = JPEG, b = JPEG, c = JPEG] = parts;
    await t.importOf({ [`${one}/x.flac`]: a, [`${two}/x.flac`]: b, [`${three}/x.flac`]: c });

    expect(names(t.root, 3)).toEqual(parts.map((part) => new TextDecoder().decode(part)));
  });

  test.each([
    ["X.flac", "X (1).flac", 700],
    ["X.flac", "X - Copy.flac", 700],
    ["X.flac", "X (1).flac", 800],
    ["one.flac", "two.flac", 700],
  ])("does not make parts of %s and %s (%d s)", async (one, two, seconds) => {
    const t = await setup(audiobook);
    const files = { [one]: flac(LONG), [two]: flac({ seconds }) };

    await expect(t.importOf(files)).rejects.toThrow("copies");
    expect(t.onDisk()).toEqual([]);
  });

  test.each([
    [`${TITLE} (Disc One)`, `${TITLE} (Disc Two)`],
    [`${TITLE} - 01`, `${TITLE} - 02`],
    [`${TITLE}, Chapter 1`, `${TITLE}, Chapter 2`],
  ])("takes the albums %s and %s as one book", async (one, two) => {
    const t = await setup(audiobook);
    await t.importOf({ "a.flac": tagged(one), "b.flac": tagged(two, ["GENRE=x"]) });
    expect(t.rows()).toHaveLength(2);
  });

  test("asks about other differences in the album tags, and takes them when told", async () => {
    const t = await setup(audiobook);
    const files = {
      "01.flac": tagged(TITLE),
      "02.flac": tagged(`${TITLE} remastered tape`),
    };
    await expect(t.importOf(files)).rejects.toBeInstanceOf(ConfirmableImportError);
    await t.importOf(files, { confirmed: true });
    expect(t.rows()).toHaveLength(2);
  });
});

describe("a book file that does not name its title", () => {
  test.each([
    ["totally unrelated.mobi", mobi({})],
    ["totally unrelated.epub", epub({ authors: [] })],
    ["unrelated.epub", epub({ authors: [AUTHOR] })],
  ])("needs a name that fits: %s", async (name, data) => {
    const t = await setup();
    await expect(
      t.importOf({ [name]: data }, { releaseTitle: "some upload 1234" }),
    ).rejects.toBeInstanceOf(ConfirmableImportError);
  });

  test("is taken when its name fits", async () => {
    const t = await setup();
    await t.importOf({ [`${AUTHOR} - ${TITLE}.mobi`]: mobi({}) });
    expect(t.rows()).toHaveLength(1);
  });
});
