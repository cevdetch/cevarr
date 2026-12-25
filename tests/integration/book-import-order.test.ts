import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConfirmableImportError } from "../../src/core/import/audio/confirmable-import-error";
import { flac } from "../fixtures/audio";
import { epub } from "../fixtures/book-files";
import {
  AUTHOR,
  closeDatabases,
  FOLDER,
  LONG,
  OWN,
  removal,
  setup,
  TITLE,
} from "../fixtures/book-library";
import { removeItem } from "../../src/core/library/removal";
import type { Setup } from "../fixtures/book-library";

afterEach(closeDatabases);

const audiobook = { module: "audiobooks" } as const;
const COPY = { mode: "copy" } as const;
const JOURNAL = `${FOLDER}/.cevarr-placing`;
const OPF = `${FOLDER}/metadata.opf`;

/** A file name and its track tag. */
type Track = readonly [string, number?];

function partsOf(tracks: readonly Track[]): readonly (readonly [string, Uint8Array])[] {
  return tracks.map(([name, track], index) => {
    const number = track === undefined ? [] : [`TRACKNUMBER=${String(track)}`];
    // Each of its own size, so that no two look like copies.
    const note = `NOTE=${"x".repeat(index)}`;
    const comments = [`ALBUM=${TITLE}`, `ARTIST=${AUTHOR}`, note, ...number];
    return [`${name}.flac`, flac({ seconds: 600 + index, comments })] as const;
  });
}

/** The imported files, as their places in the list they were given in. */
function heard(
  t: Readonly<Pick<Setup, "root">>,
  files: readonly Readonly<Uint8Array>[],
): readonly number[] {
  return files.map((_file, at) => {
    const name = `${FOLDER}/${TITLE} - 0${String(at + 1)}.flac`;
    const found = readFileSync(path.join(t.root, name));
    return files.findIndex((file) => found.equals(file));
  });
}

describe("the order of the parts", () => {
  test.each<[string, readonly Track[]]>([
    [
      "parts of chapters",
      [
        ["Chapter 1 Part 1", 1],
        ["Chapter 1 Part 2", 2],
        ["Chapter 2 Part 1", 3],
        ["Chapter 2 Part 2", 4],
      ],
    ],
    [
      "a part named in the middle",
      [
        ["Opening", 1],
        ["Part One", 2],
        ["Interlude", 3],
        ["Part Two", 4],
        ["End", 5],
      ],
    ],
    ["numbers in words", [["Chapter Two"], ["Chapter Three"], ["Chapter Eleven"]]],
    ["discs in words in the names", [["Disc One - 2"], ["Disc Two - 1"], ["Disc Three - 1"]]],
    ["twenty and more", [["Part Nineteen"], ["Part Twenty"], ["Part Twenty One"]]],
    ["numbered names over partial tags", [["01", 2], ["02", 1], ["03"]]],
    ["discs marked behind the track", [["01 - CD1"], ["02 - CD1"], ["01 - CD2"], ["02 - CD2"]]],
    [
      "discs marked in brackets",
      [
        ["Track 01 (Disc 1)", 1],
        ["Track 02 (Disc 1)", 2],
        ["Track 01 (Disc 2)", 1],
        ["Track 02 (Disc 2)", 2],
      ],
    ],
    [
      "credits around chapters",
      [["Opening Credits"], ["Chapter 1"], ["Chapter 2"], ["End Credits"]],
    ],
    [
      "credits around tagged chapters",
      [["Opening Credits"], ["Chapter 1", 1], ["Chapter 2", 2], ["End Credits"]],
    ],
    [
      "openers and closers in their sequence",
      [["Opening Credits"], ["Foreword"], ["Prologue"], ["Chapter 1"], ["Epilogue"], ["Outro"]],
    ],
    [
      "track tags over a name like an opener's",
      [["Arrakis", 1], ["Muaddib", 2], ["Prologue", 3], ["Caladan", 4], ["End Credits"]],
    ],
    [
      "tracks counted on over disc folders",
      [
        ["CD1/a", 1],
        ["CD1/b", 2],
        ["CD2/c", 3],
        ["CD2/d", 4],
      ],
    ],
    ["Turkish openers and closers", [["Önsöz"], ["Bölüm 1"], ["Bölüm 2"], ["Sonsöz"]]],
    ["German openers and closers", [["Vorwort"], ["Kapitel 1"], ["Nachwort"], ["Danksagung"]]],
    [
      "loose credits beside disc folders",
      [["Intro"], ["CD1/01"], ["CD1/02"], ["CD2/01"], ["End Credits"]],
    ],
  ])("follows %s", async (_case, tracks) => {
    const t = await setup(audiobook);
    const parts = partsOf(tracks);
    await t.importOf(Object.fromEntries(parts.toReversed()));

    expect(
      heard(
        t,
        parts.map(([, data]) => data),
      ),
    ).toEqual(tracks.map((_track, at) => at));
  });

  test.each<[string, readonly Track[]]>([
    ["partial tags against names", [["Alpha", 2], ["Beta", 1], ["Gamma"]]],
    [
      "a track number twice",
      [
        ["Alpha", 1],
        ["Beta", 1],
      ],
    ],
    [
      "disc marks in only some names",
      [["Track 01"], ["Track 02"], ["Track 01 CD2"], ["Track 02 CD2"]],
    ],
    [
      "track tags against disc folders",
      [
        ["CD1/a", 3],
        ["CD1/b", 4],
        ["CD2/c", 1],
        ["CD2/d", 2],
      ],
    ],
    ["a number twice in names", [["01 - Alpha"], ["01 - Beta"]]],
    [
      "tracks that start over in each Part",
      [
        ["Track 01 - Part 1", 1],
        ["Track 02 - Part 1", 2],
        ["Track 01 - Part 2", 1],
        ["Track 02 - Part 2", 2],
      ],
    ],
    ["a file without a number among numbered ones", [["Chapter 1"], ["Chapter 2"], ["Interlude"]]],
    ["a file without a number among tagged ones", [["One", 1], ["Two", 2], ["Interlude"]]],
    ["a loose file beside disc folders", [["Bonus"], ["CD1/01"], ["CD1/02"], ["CD2/01"]]],
  ])("asks about %s", async (_case, tracks) => {
    const t = await setup(audiobook);

    const files = Object.fromEntries(partsOf(tracks));

    await expect(t.importOf(files)).rejects.toBeInstanceOf(ConfirmableImportError);
    expect(t.onDisk()).toEqual([]);
  });
});

/** The files are placed and the rows are not written, as after a crash. */
async function cutOff(
  sql: (statement: string) => unknown,
  run: () => Promise<unknown>,
): Promise<void> {
  sql("CREATE TRIGGER cut BEFORE INSERT ON media_files BEGIN SELECT RAISE(ABORT, 'cut off'); END");
  await expect(run()).rejects.toThrow("cut off");
  sql("DROP TRIGGER cut");
}

const FOUR = Object.fromEntries(
  [1, 2, 3, 4].map((part) => [`0${String(part)}.flac`, flac({ seconds: 600 + part })]),
);
const ONE = { [`${TITLE}.flac`]: flac(LONG) };
const FIRST = `${FOLDER}/${TITLE} - 01.flac`;

/** A library with the four parts of an import that was cut off. */
async function left(): Promise<Setup> {
  const t = await setup(audiobook);
  await cutOff(
    (statement) => t.db.run(statement),
    async () => t.importOf(FOUR, COPY),
  );
  return t;
}

describe("the leftovers of a cut off import", () => {
  test("are removed by another download of the item", async () => {
    const t = await left();
    await t.importOf(ONE, COPY);

    expect(t.onDisk()).toEqual([`${FOLDER}/${TITLE}.flac`, OPF]);
  });

  test("stay when they were changed, and stop the import", async () => {
    const t = await left();
    writeFileSync(path.join(t.root, FIRST), "mine");

    await expect(t.importOf(ONE, COPY)).rejects.toThrow("not imported");
    expect(readFileSync(path.join(t.root, FIRST), "utf8")).toBe("mine");
  });

  test("can still be finished after the other format was imported", async () => {
    const t = await setup();
    const heardToo = t.addItem({ title: TITLE, module: "audiobooks" });
    const files = { "a.epub": epub(OWN) };
    await cutOff(
      (statement) => t.db.run(statement),
      async () => t.importOf(files, COPY),
    );
    await t.importOf(ONE, { ...COPY, item: heardToo });
    await t.importOf(files, COPY);

    expect(t.rows()).toHaveLength(1);
  });

  test("are the user's when the journal is damaged", async () => {
    const t = await left();
    writeFileSync(path.join(t.root, JOURNAL), "{not json");

    await expect(t.importOf(FOUR, COPY)).rejects.toThrow("not imported");
    expect(t.onDisk()).toContain(FIRST);
  });

  test("are the user's when the journal is a symlink, which is not written through", async () => {
    const t = await left();
    const outside = path.join(path.dirname(t.root), "outside.json");
    renameSync(path.join(t.root, JOURNAL), outside);
    const content = readFileSync(outside, "utf8");
    symlinkSync(outside, path.join(t.root, JOURNAL));

    await expect(t.importOf(FOUR, COPY)).rejects.toThrow("not imported");
    expect(readFileSync(outside, "utf8")).toBe(content);
  });
});

describe("the leftovers of an import that was recorded", () => {
  test("stay when the item that reuses the id imports into the folder", async () => {
    const t = await left();
    // The rows were committed; the process stopped before the journal was cleared.
    t.downloads.markImported(1);
    const gone = { module: "audiobooks", itemId: t.item.id, deleteFiles: false } as const;
    await removeItem(removal(t), gone);
    const added = t.addItem({ title: TITLE });
    expect(added.id).toBe(t.item.id);

    await expect(t.importOf(ONE, { ...COPY, item: added })).rejects.toThrow("not imported");
    expect(t.onDisk()).toContain(FIRST);
  });

  test("stay while the download is marked imported", async () => {
    const t = await left();
    t.downloads.markImported(1);

    await expect(t.importOf(ONE, COPY)).rejects.toThrow("not imported");
    expect(t.onDisk()).toContain(FIRST);
  });
});

describe("removing an item with a leftover journal in its folder", () => {
  test("takes the journal with the empty folder", async () => {
    const t = await setup();
    await t.importOf({ "a.epub": epub(OWN) });
    writeFileSync(path.join(t.root, JOURNAL), "[]");
    await t.remove();

    expect(t.onDisk()).toEqual([]);
  });

  test("leaves the user's files", async () => {
    const t = await setup();
    await t.importOf({ "a.epub": epub(OWN) });
    writeFileSync(path.join(t.root, JOURNAL), "[]");
    writeFileSync(path.join(t.root, FOLDER, "notes.txt"), "mine");
    await t.remove();

    expect(t.onDisk()).toContain(`${FOLDER}/notes.txt`);
  });
});
