import { afterEach, describe, expect, test } from "bun:test";
import { flac } from "../fixtures/audio";
import { epub, mobi } from "../fixtures/book-files";
import { AUTHOR, closeDatabases, LONG, setup, TITLE } from "../fixtures/book-library";
import type { Setup } from "../fixtures/book-library";

afterEach(closeDatabases);

interface Wanted {
  readonly title: string;
  readonly series?: { readonly name: string; readonly position: string | null };
}

const DUNE: Wanted = { title: "Dune" };
const ELVES: Wanted = { title: "Blood of Elves", series: { name: "The Witcher", position: "1" } };
const WOLF: Wanted = { title: "Der Steppenwolf" };
const KURK: Wanted = { title: TITLE };
const HOBBIT: Wanted = { title: "The Hobbit" };
const MILL: Wanted = { title: "Değirmen" };

interface Audio {
  readonly book: Wanted;
  readonly album?: string;
  readonly title?: string;
  readonly file?: string;
}

interface Ebook {
  readonly book: Wanted;
  readonly title: string;
  readonly format?: "epub" | "mobi" | "azw3";
}

/** A file and a download that name no book. */
const UNNAMED = "some upload";

function filesOf(row: Readonly<Audio | Ebook>, isEbook: boolean): Record<string, Uint8Array> {
  if (isEbook) {
    const { title, format = "epub" } = row as Ebook;
    const data = { title, authors: [AUTHOR] };
    return { [`book.${format}`]: format === "epub" ? epub(data) : mobi(data) };
  }
  const { album, title, file = "01" } = row as Audio;
  const comments = [
    ...(album === undefined ? [] : [`ALBUM=${album}`, `ARTIST=${AUTHOR}`]),
    ...(title === undefined ? [] : [`TITLE=${title}`]),
  ];
  return { [`${file}.flac`]: flac({ ...LONG, comments }) };
}

/** Imports for a book of the author, who also wrote the others. */
async function importing(
  row: Readonly<Audio | Ebook>,
  others: readonly string[],
  extra: { readonly confirmed?: boolean } = {},
): Promise<{ readonly t: Setup; readonly run: () => Promise<unknown> }> {
  const isEbook = !("album" in row || "file" in row) && "title" in row;
  const module = isEbook ? "ebooks" : "audiobooks";
  const { title, series } = row.book;
  const t = await setup({ module, ...(series === undefined ? {} : { series }) });
  const item = title === TITLE ? t.item : t.addItem({ title, ...(series ? { series } : {}) });
  for (const other of others) {
    t.addItem({ title: other });
  }
  const release = "file" in row && row.file === UNNAMED ? { releaseTitle: UNNAMED } : {};
  return { t, run: async () => t.importOf(filesOf(row, isEbook), { item, ...release, ...extra }) };
}

const GOOD_AUDIO: readonly Audio[] = [
  { book: ELVES, album: "The Witcher", title: "Blood of Elves" },
  { book: ELVES, album: "Blood of Elves (The Witcher, Book 1)" },
  { book: ELVES, album: "The Witcher 1 - Blood of Elves" },
  { book: DUNE, album: "Dune - 2007" },
  { book: DUNE, album: "Dune - Read by Simon Vance" },
  { book: DUNE, album: "Dune, narrated by Simon Vance" },
  { book: DUNE, album: "Dune Retail MP3" },
  { book: DUNE, album: "Dune: 40th Anniversary Edition" },
  { book: DUNE, album: "Dune: A Novel of the Desert" },
  { book: DUNE, album: "Dune - Deluxe Edition (Unabridged)" },
  { book: DUNE, album: "Dune", title: "Chapter 1" },
  { book: DUNE, album: "Dune, Part 1", title: "Dune" },
  { book: HOBBIT, album: "The Hobbit: There and Back Again" },
  { book: HOBBIT, album: "The Hobbit - 75th Anniversary Edition" },
  { book: WOLF, album: "Der Steppenwolf - Ungekürzt" },
  { book: WOLF, album: "Der Steppenwolf: Gelesen von Ulrich Matthes" },
  { book: WOLF, album: "Der Steppenwolf (Hörbuch)" },
  { book: WOLF, album: "Der Steppenwolf Sonderausgabe" },
  { book: KURK, album: `${TITLE} - Seslendiren: Mert Turak` },
  { book: KURK, album: `${TITLE} Sesli Kitap` },
  { book: KURK, album: `${AUTHOR} - ${TITLE}`, title: "Bölüm 1" },
  { book: DUNE, title: "Dune", file: "Dune" },
  { book: DUNE, file: "Dune" },
  { book: DUNE, file: "Dune/01" },
  { book: KURK, file: `${AUTHOR} - ${TITLE}` },
  { book: DUNE, album: "Dune (Unabridged)" },
  { book: DUNE, album: "Dune [+PDF Companion]" },
  { book: DUNE, album: "Dune", title: "Dune (Unabridged)" },
  { book: WOLF, album: "Der Steppenwolf (Ungekürzt)" },
  { book: KURK, album: `${TITLE} (Kısaltılmamış)` },
  { book: KURK, album: `${TITLE} - Tam Metin` },
  { book: MILL, album: "Değirmen, Öyküler" },
  { book: KURK, album: `YKY - ${TITLE}` },
];

const GOOD_EBOOKS: readonly Ebook[] = [
  { book: DUNE, title: "Dune" },
  { book: DUNE, title: "Dune: Deluxe Edition" },
  { book: DUNE, title: "Dune (Dune Chronicles, Book 1)", format: "azw3" },
  { book: DUNE, title: "Dune - A Novel", format: "mobi" },
  { book: HOBBIT, title: "The Hobbit: or, There and Back Again" },
  { book: ELVES, title: "Blood of Elves (The Witcher)" },
  { book: ELVES, title: "The Witcher: Blood of Elves", format: "mobi" },
  { book: WOLF, title: "Der Steppenwolf: Roman" },
  { book: KURK, title: `${TITLE} - Roman`, format: "azw3" },
  { book: KURK, title: TITLE },
  { book: MILL, title: "Değirmen, Öyküler" },
  { book: KURK, title: `YKY - ${TITLE}`, format: "mobi" },
];

const OTHERS = ["Dune Messiah", "Children of Dune", "Icimizdeki Seytan", "Time of Contempt"];

interface Wrong {
  readonly row: Audio | Ebook;
  /** The other books of the author that are known. */
  readonly known?: readonly string[];
}

/** The wanted book, but shortened, retold or about it. */
const OTHER_VERSIONS: readonly (Audio | Ebook)[] = [
  { book: DUNE, album: "Dune (Abridged)" },
  { book: DUNE, album: "Dune (Summary)" },
  { book: DUNE, album: "Dune [Dramatized Adaptation]" },
  { book: DUNE, album: "Dune", title: "Dune (Abridged)" },
  { book: DUNE, album: "Dune - Zusammenfassung" },
  { book: WOLF, album: "Der Steppenwolf (Gekürzt)" },
  { book: WOLF, album: "Der Steppenwolf - Gekürzte Fassung" },
  { book: WOLF, album: "Der Steppenwolf - Hörspiel" },
  { book: KURK, album: `${TITLE} - Özet` },
  { book: KURK, album: `${TITLE} (Kısaltılmış)` },
  { book: KURK, album: `${TITLE}: Uyarlama` },
  { book: DUNE, title: "Dune (Abridged)" },
  { book: DUNE, title: "Dune (Summary)", format: "mobi" },
  { book: DUNE, title: "Dune (Dramatized Adaptation)", format: "azw3" },
  { book: KURK, title: `${TITLE} - Özet` },
];

const WRONG: readonly Wrong[] = [
  { row: { book: DUNE, album: "Dune Messiah" } },
  { row: { book: DUNE, album: "Dune Messiah" }, known: OTHERS },
  { row: { book: DUNE, album: "Dune: Messiah" }, known: ["Dune Messiah"] },
  { row: { book: DUNE, album: "Dune - Children of Dune" }, known: OTHERS },
  { row: { book: DUNE, album: "Dune: Summary" } },
  { row: { book: DUNE, album: "Heretics of Dune" } },
  { row: { book: DUNE, album: "Dune", title: "Dune Messiah" }, known: OTHERS },
  { row: { book: KURK, album: "Icimizdeki Seytan" } },
  { row: { book: KURK, album: `${TITLE}: Icimizdeki Seytan` }, known: OTHERS },
  { row: { book: ELVES, album: "The Witcher", title: "Time of Contempt" }, known: OTHERS },
  { row: { book: ELVES, album: "The Witcher" } },
  { row: { book: DUNE, file: UNNAMED } },
  { row: { book: DUNE, title: "Dune Messiah" } },
  { row: { book: DUNE, title: "Dune Messiah", format: "mobi" } },
  { row: { book: DUNE, title: "Dune Messiah", format: "azw3" }, known: OTHERS },
  { row: { book: DUNE, title: "Heretics of Dune" } },
  { row: { book: DUNE, title: "Dune Messiah Deluxe Edition" } },
  { row: { book: DUNE, title: "Dune: A Study Guide" } },
  { row: { book: KURK, title: "Icimizdeki Seytan" } },
  ...OTHER_VERSIONS.map((row) => ({ row })),
];

function told(row: Readonly<Audio | Ebook>): string {
  const { book, ...rest } = row;
  return `${book.title}: ${Object.values(rest).join(" | ")}`;
}

describe("names of the wanted book", () => {
  test.each([...GOOD_AUDIO, ...GOOD_EBOOKS].map((row) => [told(row), row] as const))(
    "does not wait for %s",
    async (_name, row) => {
      const { t, run } = await importing(
        row,
        OTHERS.filter((other) => other !== row.book.title),
      );
      await run();
      expect(t.onDisk().length).toBeGreaterThan(0);
    },
  );
});

describe("names of something else", () => {
  test.each(WRONG.map(({ row, known = [] }) => [told(row), row, known] as const))(
    "waits for %s",
    async (_name, row, known) => {
      const { t, run } = await importing(row, known);
      await expect(run()).rejects.toThrow();
      expect(t.onDisk()).toEqual([]);
    },
  );
});

test.each(OTHER_VERSIONS.map((row) => [told(row), row] as const))(
  "takes %s when told",
  async (_name, row) => {
    const { t, run } = await importing(row, [], { confirmed: true });
    await run();
    expect(t.onDisk().length).toBeGreaterThan(0);
  },
);
