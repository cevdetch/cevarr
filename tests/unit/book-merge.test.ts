import { describe, expect, test } from "bun:test";
import { editionTitles, mergeAuthors, mergeWorks, titleKey } from "../../src/core/books/merge";
import type { AuthorRecord, MergedWork, WorkRecord } from "../../src/core/books/merge";
import { ROWLING, SABAHATTIN_ALI } from "../fixtures/books";

const ali = mergeWorks(SABAHATTIN_ALI, {
  authorNames: ["Sabahattin Ali"],
  birthYear: 1907,
  currentYear: 2026,
});
const rowling = mergeWorks(ROWLING, {
  authorNames: ["J. K. Rowling", "Robert Galbraith"],
  birthYear: 1965,
  currentYear: 2026,
});

function named(works: readonly MergedWork[], title: string): MergedWork[] {
  return works.filter((work) => work.title === title);
}

function record(id: string, title: string, extra: Partial<WorkRecord> = {}): WorkRecord {
  return {
    id,
    title,
    subtitle: "",
    firstPublished: null,
    editionCount: 1,
    languages: [],
    coverId: null,
    ...extra,
  };
}

const merge = (records: readonly WorkRecord[]): readonly MergedWork[] =>
  mergeWorks(records, { authorNames: ["Ann Author"], birthYear: null, currentYear: 2026 });

describe("titleKey", () => {
  test("ignores case, accents, Turkish letters, punctuation and a leading article", () => {
    expect(titleKey("The İçimizdeki Şeytan!")).toBe("icimizdeki seytan");
    expect(titleKey("KUYUCAKLI Yusuf")).toBe(titleKey("Kuyucaklı Yusuf"));
    expect(titleKey("The Outsider")).toBe(titleKey("outsider"));
    expect(titleKey("The")).toBe("the");
  });
});

describe("mergeWorks", () => {
  test("makes one work of the copies, under the record with the most editions", () => {
    const [madonna] = ali;

    expect(madonna?.id).toBe("OL24327596W");
    expect(madonna?.title).toBe("Kürk Mantolu Madonna");
    expect(madonna?.otherIds).toContain("OL1020029W");
    // A subtitle that says what kind of text it is does not make another work.
    expect(madonna?.otherIds).toContain("OL44955394W");
    expect(madonna?.firstPublished).toBe(1943);
    expect(madonna?.languages).toEqual(["en", "tr"]);
    expect(named(ali, "Kürk Mantolu Madonna")).toHaveLength(1);
  });

  test("leaves a typo, a picture edition and a translation alone", () => {
    for (const title of [
      "Kürt Mantolu Madonna",
      "Resimli Kürk Mantolu Madonna",
      "Madonna in a Fur Coat",
    ]) {
      expect(named(ali, title).map((work) => work.kind)).toEqual(["work"]);
    }
  });

  test("marks sets and collections", () => {
    const kinds = new Map(ali.map((work) => [work.title, work.kind]));

    expect(kinds.get("Sabahattin Ali Seti")).toBe("box set");
    expect(kinds.get("Sabahattin Ali 3'lü Set")).toBe("box set");
    expect(kinds.get("Sabahattin Ali Tüm Eserleri")).toBe("collection");
    expect(kinds.get("Bütün öyküleri")).toBe("collection");
    expect(kinds.get("Kuyucaklı Yusuf - İçimizdeki Şeytan")).toBe("collection");
    expect(kinds.get("Kagni / Ses")).toBe("collection");
    expect(kinds.get("Kuyucakli Yusuf")).toBe("work");
  });

  test("marks box sets, study guides and split parts of an English author", () => {
    const kinds = new Map(rowling.map((work) => [work.title, work.kind]));

    expect(kinds.get("Harry Potter (series) 1-7")).toBe("box set");
    expect(kinds.get("Harry Potter Boxed Set")).toBe("box set");
    expect(kinds.get("J.K. Rowling Collection 3 Books Set")).toBe("box set");
    expect(kinds.get("Harry Potter and the Chamber of Secrets (SparkNotes Literature Guide)")).toBe(
      "study guide",
    );
    expect(kinds.get("Harry Potter and the Philosopher's Stone [1/2]")).toBe("part");
  });

  test("keeps a screenplay apart from the book", () => {
    const [book] = named(rowling, "Fantastic Beasts and Where to Find Them");

    expect(book?.otherIds).toEqual(["OL40716312W"]);
    expect(
      named(rowling, "Fantastic Beasts and Where to Find Them. The Original Screenplay"),
    ).toHaveLength(1);
  });

  test("merges a subtitle variant only when the title also stands alone", () => {
    const works = merge([
      record("1", "Dune", { editionCount: 9 }),
      record("2", "The Dune"),
      record("3", "Dune: A Novel"),
      record("4", "Dune (Ann Author)"),
      record("5", "Dune: Ann Author"),
      record("6", "Saga: Winter"),
      record("7", "Saga: Summer"),
    ]);

    expect(works.map((work) => [work.id, work.otherIds])).toEqual([
      ["1", ["2", "3", "4", "5"]],
      ["6", []],
      ["7", []],
    ]);
  });

  test("keeps two subtitles of one title apart", () => {
    const works = merge([
      record("1", "Beasts", { subtitle: "Crimes" }),
      record("2", "Beasts", { subtitle: "Secrets" }),
    ]);

    expect(works).toHaveLength(2);
  });

  test("marks summaries and drops records without a title", () => {
    const works = merge([record("1", "Summary of Dune"), record("2", "__None__")]);

    expect(works.map((work) => work.kind)).toEqual(["summary"]);
  });

  test("takes the earliest year that can be true", () => {
    const [work] = mergeWorks(
      [
        record("1", "Old", { firstPublished: 1900 }),
        record("2", "Old", { firstPublished: 1910 }),
        record("3", "Old", { firstPublished: 2030 }),
        record("4", "Old", { firstPublished: 1950 }),
        record("5", "Old", { firstPublished: 1940 }),
      ],
      { authorNames: [], birthYear: 1920, currentYear: 2026 },
    );

    expect(work?.firstPublished).toBe(1940);
  });
});

const author = (id: string, name: string, extra: Partial<AuthorRecord> = {}): AuthorRecord => ({
  id,
  name,
  aliases: [],
  birthDate: null,
  workCount: 1,
  ...extra,
});

describe("mergeAuthors", () => {
  test("makes one person of the records of the same name", () => {
    const merged = mergeAuthors([
      author("b", "SABAHATTİN ALİ"),
      author("a", "Sabahattin Ali", { birthDate: "25 February 1907", workCount: 200 }),
      author("c", "Ali Sabahattin", { aliases: ["Sabahattin Ali"] }),
      author("d", "Sabahattin Ali", { birthDate: "1970" }),
    ]);

    expect(merged.map((entry) => [entry.id, entry.otherIds, entry.workCount])).toEqual([
      ["a", ["b", "c"], 202],
      ["d", [], 1],
    ]);
    expect(merged[0]?.aliases).toContain("Ali Sabahattin");
  });
});

describe("editionTitles", () => {
  test("lists each language's titles, the most common first", () => {
    expect(
      editionTitles([
        { title: "Madonna in a Fur Coat", languages: ["en"] },
        { title: "Kurk Mantolu Madonna", languages: ["tr"] },
        { title: "Kürk Mantolu Madonna", languages: ["tr"] },
        { title: "Bilingual", languages: ["en", "tr"] },
        { title: "Unmarked", languages: [] },
      ]),
    ).toEqual([
      { title: "Kurk Mantolu Madonna", language: "tr" },
      { title: "Madonna in a Fur Coat", language: "en" },
    ]);
  });

  test("names a title as most editions write it", () => {
    expect(
      editionTitles(
        ["Martian", "The Martian :", "The Martian", "Der Marsianer"].map((title) => ({
          title,
          languages: [title.startsWith("Der") ? "de" : "en"],
        })),
      ),
    ).toEqual([
      { title: "The Martian", language: "en" },
      { title: "Der Marsianer", language: "de" },
    ]);
  });
});
