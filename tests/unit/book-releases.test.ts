import { describe, expect, test } from "bun:test";

import {
  AUDIOBOOK_QUALITIES,
  bookSearchQueries,
  EBOOK_QUALITIES,
  matchBookRelease,
  parseBookQuality,
  parseBookRelease,
} from "../../src/core/releases/books";
import type { BookFacts, BookFormat, BookMatch } from "../../src/core/releases/books";

const MB = 1e6;

function facts(author: string, titles: string[], more: Partial<BookFacts> = {}): BookFacts {
  return {
    titles,
    subtitles: [],
    otherLanguageTitles: [],
    authors: [{ name: author, aliases: [] }],
    series: null,
    language: "en",
    englishTitle: titles[0] ?? null,
    format: "ebook",
    otherTitles: [],
    ...more,
  };
}

function verdict(
  wanted: BookFacts,
  format: BookFormat,
  { title, mb = 5, categories = [] }: { title: string; mb?: number; categories?: number[] },
): BookMatch["verdict"] {
  return matchBookRelease({ title, size: mb * MB, categories }, { ...wanted, format }).verdict;
}

const harbor = facts("Mara Ellison", ["The Long Harbor"], {
  otherLanguageTitles: [{ title: "Der lange Hafen", language: "de" }],
  series: { name: "Tidewater", position: 2 },
  otherTitles: ["The Salt Road"],
});

const INVENTED: [string, BookFormat, BookMatch["verdict"]][] = [
  ["Mara Ellison - The Long Harbor (2019) [EPUB]", "ebook", "match"],
  ["Mara.Ellison-The.Long.Harbor.2019.RETAIL.EPUB.eBook-GRP", "ebook", "match"],
  ["The Long Harbor by Mara Ellison [ENG / EPUB MOBI]", "ebook", "match"],
  ["Ellison, Mara - The Long Harbor (retail) (azw3)", "ebook", "match"],
  ["M. Ellison - The Long Harbor.pdf", "ebook", "match"],
  ["Mara Ellison - Tidewater 02 - The Long Harbor (epub)", "ebook", "match"],
  ["Mara Ellison - [Tidewater #2] - The Long Harbor [mobi]", "ebook", "match"],
  ["The Long Harbor (Tidewater, Book 2) - Mara Ellison EPUB", "ebook", "match"],
  ["Mara Ellison - The Long Harbor (Unabridged) M4B 64kbps", "audiobook", "match"],
  ["Mara Ellison - The Long Harbor - read by Sam Orr [MP3 128 kbps]", "audiobook", "match"],
  ["The Long Harbor - Mara Ellison (Narrated by Sam Orr) Audiobook", "audiobook", "match"],
  ["Mara Ellison - The Long Harbor (Abridged) MP3", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor [2019] {Sam Orr} 62.8k 22.05khz", "audiobook", "match"],
  ["Mara Ellison - The Long Harbor Disc 1 of 9 MP3", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor sample EPUB", "ebook", "no"],
  ["The Long Harbor - Jonas Pike (EPUB)", "ebook", "no"],
  ["The Long Harbor (2019) 1080p BluRay x264", "ebook", "no"],
  ["The Long Harbor OST FLAC", "audiobook", "no"],
  ["Summary of The Long Harbor by Mara Ellison EPUB", "ebook", "no"],
  ["Study Guide: The Long Harbor (Mara Ellison) PDF", "ebook", "no"],
  ["Workbook for Mara Ellison's The Long Harbor epub", "ebook", "no"],
  ["The Long Harbor Companion - Mara Ellison EPUB", "ebook", "no"],
  ["Mara Ellison - Return to the Long Harbor EPUB", "ebook", "unsure"],
  ["Mara Ellison - The Long Harbor Lights EPUB", "ebook", "unsure"],
  ["Mara Ellison - Tidewater 01 - The Salt Road EPUB", "ebook", "no"],
  ["Mara Ellison - Tidewater 03 EPUB", "ebook", "no"],
  ["Mara Ellison - Tidewater Books 1-4 [EPUB]", "ebook", "unsure"],
  ["Mara Ellison - Tidewater Complete Series M4B", "audiobook", "unsure"],
  ["Mara Ellison Collection (12 books) epub mobi", "ebook", "unsure"],
  ["Mara Ellison - Tidewater Box Set (Books 3-5) EPUB", "ebook", "no"],
  ["Mara Ellison - The Long Harbor GERMAN EPUB", "ebook", "no"],
  ["Mara Ellison - Der lange Hafen (DE) MP3 Hoerbuch", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor [FRENCH] M4B", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor [MULTI] EPUB", "ebook", "match"],
  ["Mara Ellison - It Ends in French Harbor EPUB", "ebook", "no"],
  ["Harbor Monthly Magazine - The Long Harbor Issue 7 2019 PDF", "ebook", "no"],
  ["The Long Harbor 002 (2019) (Digital) (Grp).cbz", "ebook", "no"],
  ["The Long Harbor - Graphic Novel - Mara Ellison CBR", "ebook", "no"],
  ["Mara Ellison - The Long Harbor (AAX)", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor EPUB.exe", "ebook", "no"],
  ["Mara Ellison - The Long Harbor", "ebook", "unsure"],
  ["The Long Harbor by Mara Ellison [ENG / M4B]", "audiobook", "match"],
  ["Mara Ellison - The Long Harbor (Abridged) M4B", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor (Summary) EPUB", "ebook", "no"],
  ["Mara Ellison - The Long Harbor (Dramatized Adaptation) M4B", "audiobook", "unsure"],
  ["Mara Ellison - The Long Harbor - Özet EPUB", "ebook", "no"],
  ["Mara Ellison - The Long Harbor (Özet) EPUB", "ebook", "no"],
  ["Mara Ellison - The Long Harbor (Zusammenfassung) EPUB", "ebook", "no"],
  ["Mara Ellison - The Long Harbor (Uyarlama) M4B", "audiobook", "unsure"],
  ["Mara Ellison - The Long Harbor (Kısaltılmış) M4B", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor (Gekürzt) M4B", "audiobook", "no"],
  ["Mara Ellison - The Long Harbor (Ungekürzt) M4B", "audiobook", "match"],
];

describe("invented release names", () => {
  test.each(INVENTED)("%s", (title, format, expected) => {
    expect(verdict(harbor, format, { title })).toBe(expected);
  });

  test.each<[string, Record<string, unknown>]>([
    ["Mara Ellison - The Long Harbor (2019) [EPUB]", { resolution: "EPUB", year: 2019 }],
    [
      "Mara.Ellison-The.Long.Harbor.2019.RETAIL.EPUB.eBook-GRP",
      { resolution: "EPUB", releaseGroup: "GRP" },
    ],
    [
      "The Long Harbor by Mara Ellison [ENG / EPUB MOBI]",
      { resolution: "EPUB", language: "English" },
    ],
    ["Ellison, Mara - The Long Harbor (retail) (azw3)", { resolution: "AZW3" }],
    ["M. Ellison - The Long Harbor.pdf", { resolution: "PDF" }],
    ["Mara Ellison - Tidewater 02 - The Long Harbor (epub)", { seriesNumber: null }],
    ["Mara Ellison - [Tidewater #2] - The Long Harbor [mobi]", { seriesNumber: 2 }],
    ["The Long Harbor (Tidewater, Book 2) - Mara Ellison EPUB", { seriesNumber: 2 }],
    [
      "Mara Ellison - The Long Harbor (Unabridged) M4B 64kbps",
      { resolution: "M4B", bitrateKbps: 64 },
    ],
    [
      "Mara Ellison - The Long Harbor - read by Sam Orr [MP3 128 kbps]",
      { resolution: "MP3", bitrateKbps: 128, narrator: "Sam Orr" },
    ],
    [
      "The Long Harbor - Mara Ellison (Narrated by Sam Orr) Audiobook",
      { resolution: "Unstated", narrator: "Sam Orr" },
    ],
    ["Mara Ellison - The Long Harbor (Abridged) MP3", { abridged: true }],
    [
      "Mara Ellison - The Long Harbor [2019] {Sam Orr} 62.8k 22.05khz",
      { bitrateKbps: 63, narrator: "Sam Orr" },
    ],
    ["Mara Ellison - Tidewater Books 1-4 [EPUB]", { pack: true }],
    ["Mara Ellison - Tidewater Complete Series M4B", { pack: true }],
    ["Mara Ellison Collection (12 books) epub mobi", { pack: true }],
    ["Mara Ellison - The Long Harbor GERMAN EPUB", { language: "German" }],
    ["Mara Ellison - The Long Harbor [MULTI] EPUB", { language: "MULTI" }],
    ["The Long Harbor by Mara Ellison [ENG / M4B]", { resolution: "M4B" }],
  ])("reads %s", (title, expected) => {
    expect(parseBookRelease(title, { size: 5 * MB, categories: [] })).toMatchObject(expected);
  });

  test("another title of the author settles a longer name", () => {
    const wanted = { ...harbor, otherTitles: ["Return to the Long Harbor"] };
    expect(
      verdict(wanted, "ebook", { title: "Mara Ellison - Return to the Long Harbor EPUB" }),
    ).toBe("no");
  });

  test("a reason comes with everything but a match", () => {
    const match = matchBookRelease(
      { title: "The Long Harbor - Jonas Pike (EPUB)", size: MB, categories: [] },
      harbor,
    );
    expect(match.reason).toBe("Another author");
  });
});

type Row = [string, number, number[], BookMatch["verdict"], BookMatch["verdict"]];

// Names as indexers gave them: title, MB, categories, ebook verdict, audiobook verdict.
function table(name: string, wanted: BookFacts, rows: Row[]): void {
  describe(name, () => {
    test.each(rows)("%s", (...row) => {
      const [title, mb, categories, ebook, audiobook] = row;
      expect(verdict(wanted, "ebook", { title, mb, categories })).toBe(ebook);
      expect(verdict(wanted, "audiobook", { title, mb, categories })).toBe(audiobook);
    });
  });
}

table("Project Hail Mary", facts("Andy Weir", ["Project Hail Mary"]), [
  ["Project Hail Mary by Andy Weir EPUB", 9.8, [8000, 7020], "match", "no"],
  ["Andy Weir - Project Hail Mary", 933.9, [3030], "no", "match"],
  ["Project Hail Mary - Andy Weir", 924.7, [7000], "unsure", "unsure"],
  ["Project Hail Mary - Andy Weir exe", 43.3, [8000], "no", "no"],
  ["Project Hail Mary (2021) - Andy Weir [MP3-128kbps] (EN)", 893.4, [7000], "no", "match"],
  ["Andy Weir - Project Hail Mary - Audiobook - M4B - MrJones", 924.6, [7000], "no", "match"],
  ["Andy Weir Project Hail Mary Audiobook M4B MrJones", 924.6, [8000], "no", "match"],
  ["Andy Weir - Project Hail Mary MP3 128 MrJones", 924.6, [3030], "no", "match"],
  ["Project Hail Mary by Andy Weir EPUB MrJones", 9.8, [7020], "match", "no"],
  // Only one last word behind the format can be the uploader.
  ["Andy Weir - Project Hail Mary - M4B - Some Other", 924.6, [7000], "no", "unsure"],
  ["Andy Weir - Project Hail Mary Reborn M4B", 924.6, [7000], "no", "unsure"],
  ["Andy Weir - Project Hail Mary Audiobook Reborn", 924.6, [3030], "no", "unsure"],
  ["Andy Weir - Project Hail Mary M4B Sequel", 924.6, [7000], "no", "unsure"],
  ["Andy Weir - Project Hail Mary EPUB Excerpt", 1, [7020], "unsure", "no"],
  ["Andy Weir - Project Hail Mary EPUB Guide", 1, [7020], "unsure", "no"],
  [
    "Andy Weir - Project Hail Mary 2024 Narrato da William Angiuli",
    977.6,
    [7000],
    "unsure",
    "unsure",
  ],
]);

const eye = facts("Robert Jordan", ["The Eye of the World"], {
  series: { name: "The Wheel of Time", position: 1 },
  otherTitles: ["The Great Hunt", "New Spring"],
});

table("The Eye of the World", eye, [
  ["Eye of the World, The   Robert Jordan.epub", 1.1, [7020], "match", "no"],
  ["Robert Jordan - Wheel of time - Book 1 - Eye of the world", 702.8, [3030], "no", "match"],
  ["Robert Jordan's Eye of the world Book 1 [mp3]", 1664.3, [3030], "no", "match"],
  ["The Wheel of Time - The Eye Of The World 35 (2013) (Digital) (c2c)", 40, [7000], "no", "no"],
  ["Robert Jordan - The Eye of the World 001 - 035 (2010-2013) .cbr", 900, [7030], "no", "no"],
  [
    "Robert Jordan - Wheel of Time Books 0 14 Audiobooks & eBooks",
    9000,
    [3030],
    "unsure",
    "unsure",
  ],
  ["Robert Jordan - The Great Hunt epub", 1, [7020], "no", "no"],
]);

const guards = facts("Terry Pratchett", ["Guards! Guards!"], {
  series: { name: "Discworld", position: 8 },
});

table("Guards! Guards!", guards, [
  ["Guards Guards  Terry Pratchett epub", 0.3, [8000], "match", "no"],
  ["Guards_Guards_-_Terry_Pratchett epub", 0.3, [8000], "match", "no"],
  ["Discworld - Guards! Guards! - Terry Pratchett", 768.4, [7000], "unsure", "unsure"],
  [
    "Terry Pratchett - DW08 Guards!.Guards!.(Nigel.Planer).64Kbps.(19",
    293.7,
    [3030],
    "no",
    "unsure",
  ],
  ["Terry Pratchett - Guards Guards", 121.2, [7030], "no", "no"],
]);

table("Crime and Punishment", facts("Fyodor Dostoevsky", ["Crime and Punishment"]), [
  ["Fyodor Dostoevsky - Crime and Punishment [eBook] PDF", 2.4, [7020], "match", "no"],
  ["Fyodor Dostoevsky  Crime and Punishment (Unabridged)", 605.2, [8000], "no", "match"],
  ["Crime and Punishment - Dostoevsky epub", 1, [7020], "unsure", "no"],
]);

const sapiens = facts("Yuval Noah Harari", ["Sapiens"], {
  subtitles: ["A Brief History of Humankind"],
  otherTitles: ["Homo Deus"],
});

table("Sapiens", sapiens, [
  ["Sapiens: A Brief History of Humankind by Yuval Noah Harari EPUB", 14.4, [7020], "match", "no"],
  ["Yuval Noah Harari - SAPIENS - UNE BRÈVE HISTOIRE DE L'HUMANITÉ [MP3]", 600, [3030], "no", "no"],
  ["Yuval Noah Harari - Sapiens and Homo Deus epub", 20, [7020], "unsure", "no"],
  ["Sapiens: A Graphic History, Volume 3 - Yuval Noah Harari", 300, [7000], "no", "no"],
  ["Harari  Yuval Noah Sapiens (1125 v2 1) [ePUBCat] epub", 2.7, [8000], "unsure", "no"],
]);

table("The Outsider", facts("Stephen King", ["The Outsider"], { otherTitles: ["It"] }), [
  ["The Outsider by Stephen King EPUB", 0.8, [7020], "match", "no"],
  ["The Outsider   Stephen King", 1152.1, [3030], "no", "match"],
  ["Stephen King - L'Outsider (MP3, 64KBPS)", 500, [3030], "no", "no"],
  ["L'outsider - Stephen King - 2019 - epub – Fr.", 1, [7020], "no", "no"],
  ["Stephen King - Outsidern - Svensk", 500, [3030], "no", "no"],
]);

const decay = facts("Martha Wells", ["Platform Decay"], {
  series: { name: "The Murderbot Diaries", position: 8 },
});

table("Platform Decay", decay, [
  ["Martha Wells - Platform Decay (The Murderbot Diaries #8)", 329.4, [3030], "no", "match"],
  ["Martha Wells - The Murderbot Diaries 8 - Platform Decay m4b", 313, [8000], "no", "match"],
  [
    "The Murderbot Diaries 8 - Platform Decay (Graphic Audio) - Martha Wells",
    313,
    [7000],
    "no",
    "unsure",
  ],
  ["Martha Wells - The Murderbot Diaries 7 - Platform Decay m4b", 313, [8000], "no", "no"],
]);

const orwell = facts("George Orwell", ["1984", "Nineteen Eighty-Four"], {
  englishTitle: "Nineteen Eighty-Four",
  otherTitles: ["Animal Farm"],
});

table("1984", orwell, [
  ["Nineteen Eighty-Four (1984) by George Orwell EPUB", 1.9, [7020], "match", "no"],
  ["1984 by George Orwell (AudioBook)", 410.2, [8000], "no", "match"],
  [
    "The Ministry of Truth: A Biography of George Orwell's 1984 by Dorian Lynskey EPUB",
    3,
    [7020],
    "no",
    "no",
  ],
  ["Orwell Collection: Animal Farm & 1984 (Read by Stephen Fry)", 600, [3030], "no", "unsure"],
  ["1984 — George Orwell PDF exe", 14, [8000], "no", "no"],
  ["George Orwell   1984.epub   E kitap", 0.3, [3030], "unsure", "no"],
  ["George Orwell - 1984 (Edition augmentée et illustrée) - epub", 2, [7020], "unsure", "no"],
  [
    "Orwell  George  1984 (Trad Miguel Temprano Garcia) [28074] (r1 1) epub",
    0.5,
    [8000],
    "unsure",
    "no",
  ],
  ["1984 - George Orwell - [livre audio - mp3]", 1016.6, [7000], "no", "unsure"],
  ["(pièce radio) George Orwell - '1984' (1972) [MP3 128kbps]", 120.9, [7000], "no", "unsure"],
]);

const madonna = facts("Sabahattin Ali", ["Kürk Mantolu Madonna"], {
  language: "tr",
  englishTitle: "Madonna in a Fur Coat",
});

table("Kürk Mantolu Madonna", madonna, [
  ["Kurk Mantolu Madonna   Sabahattin Ali.epub   E kitap", 0.3, [3030], "match", "no"],
  ["Sabahattin Ali - Kürk Mantolu Madonna", 0.7, [8010], "unsure", "unsure"],
  ["Kürk Mantolu Madonna - Sabahattin Ali", 347.2, [7000], "unsure", "unsure"],
]);

const memed = facts("Yaşar Kemal", ["İnce Memed"], {
  language: "tr",
  englishTitle: "Memed, My Hawk",
});

table("İnce Memed", memed, [
  ["Yaşar Kemal İnce Memed 1", 1257.6, [7000], "unsure", "unsure"],
  ["yasar-kemal-ince-memed-1", 231.5, [7000], "unsure", "unsure"],
  ["İnce Memed", 126.6, [7000], "unsure", "unsure"],
]);

const atay = facts("Oğuz Atay", ["Tutunamayanlar"], {
  language: "tr",
  englishTitle: "The Disconnected",
});

table("Tutunamayanlar", atay, [
  ["Tutunamayanlar - Oğuz Atay", 328.8, [7000], "unsure", "unsure"],
  ["Wiki - Tutunamayanlar Wikia", 2.2, [8000], "unsure", "unsure"],
]);

const dune = facts("Frank Herbert", ["Dune"], {
  series: { name: "Dune Chronicles", position: 1 },
  otherTitles: ["Dune Messiah"],
});

describe("one part of a book", () => {
  test.each([
    "Frank Herbert - Dune (Part Two) mp3",
    "Frank Herbert - Dune Part 2 mp3",
    "Frank Herbert - Dune [Pt. II] mp3",
    "Frank Herbert - Dune Pt1 mp3",
    "Frank Herbert - Dune Teil 2 mp3",
    "Frank Herbert - Dune 2. Kısım mp3",
    "Frank Herbert - Dune Disc Three mp3",
    "Frank Herbert - Dune CD2 mp3",
    "Frank Herbert - Dune (1 of 3) mp3",
    "Frank Herbert - Dune one of three mp3",
  ])("%s", (title) => {
    expect(verdict(dune, "audiobook", { title, mb: 300, categories: [3030] })).toBe("no");
  });
});

describe("language tags and naming habits", () => {
  const it = facts("Stephen King", ["It"]);

  test("a two-letter code in brackets is a tag, even when it spells the title", () => {
    const title = "Stephen King - It (IT) epub";
    const match = matchBookRelease({ title, size: MB, categories: [7020] }, it);
    expect(match).toMatchObject({ verdict: "no", reason: "In another language" });
    expect(verdict(it, "ebook", { title: "Stephen King - It (epub)" })).toBe("match");
  });

  test.each<[BookFormat, string, BookMatch["verdict"]]>([
    ["audiobook", "Dune [Ivan Petrov, 2013, AAC] Frank Herbert", "unsure"],
    ["audiobook", "Dune - Frank Herbert (Unabridged) [Scott Brick] M4B", "match"],
    ["ebook", "Frank Herbert - Dune (PDF&EPUB&MOBİ)", "unsure"],
    ["ebook", "Frank Herbert - Dune (PDF&EPUB&MOBI)", "match"],
    ["ebook", "Frank Herbert - Dune [22852] (r1 9) epub", "unsure"],
    ["ebook", "Frank Herbert - Dune [1677] (r2.8).epub", "unsure"],
    ["ebook", "Frank Herbert - Dune [1234] (r1.2) epub", "unsure"],
    ["ebook", "Frank Herbert - Dune [1234] (r1.2) [EN] epub", "match"],
  ])("%s: %s", (format, title, expected) => {
    expect(verdict(dune, format, { title })).toBe(expected);
  });
});

test("'or' between the title and the subtitle is explained", () => {
  const hobbit = facts("J.R.R. Tolkien", ["The Hobbit"], { subtitles: ["There and Back Again"] });
  const title = "J R R Tolkien - The Hobbit, or There and Back Again (epub)";
  expect(verdict(hobbit, "ebook", { title })).toBe("match");
});

describe("language rules", () => {
  const red = facts("Orhan Pamuk", ["Benim Adım Kırmızı"], {
    language: "tr",
    englishTitle: "My Name Is Red",
  });
  const serenad = facts("Zülfü Livaneli", ["Serenad"], { language: "tr", englishTitle: "Serenad" });

  test.each<[BookFacts, string, BookMatch["verdict"]]>([
    [red, "Orhan Pamuk - Benim Adim Kirmizi epub", "match"],
    [red, "ORHAN PAMUK - BENİM ADIM KIRMIZI EPUB", "match"],
    [red, "Orhan Pamuk - My Name Is Red epub", "no"],
    [serenad, "Zülfü Livaneli - Serenad epub", "unsure"],
    [serenad, "Zülfü Livaneli - Serenad epub Türkçe", "match"],
    [serenad, "Zulfu Livaneli - Serenad epub ENG", "no"],
    [harbor, "Mara Ellison - The Long Harbor EPUB TR", "no"],
    [harbor, "Mara Ellison - The Long Harbor EPUB Turkish", "no"],
  ])("$language: %s", (wanted, title, expected) => {
    expect(verdict(wanted, "ebook", { title })).toBe(expected);
  });
});

describe("size and category", () => {
  test.each<[BookFormat, number, number, BookMatch["verdict"]]>([
    ["audiobook", 60 * 1.05, 3030, "match"],
    ["audiobook", 50, 3030, "unsure"],
    ["ebook", 2, 7020, "unsure"],
    ["ebook", 200, 7020, "unsure"],
  ])("%s of %d MB in %d", (...row) => {
    const [format, mb, category, expected] = row;
    const release = { title: "Mara Ellison - The Long Harbor", mb, categories: [category] };
    expect(verdict(harbor, format, release)).toBe(expected);
  });
});

describe("qualities", () => {
  test.each<readonly [string, string | null]>([
    ["Mara Ellison - The Long Harbor (Audiobook) FLAC", "FLAC Audiobook"],
    ["Mara Ellison - The Long Harbor (Audiobook) MP3 FLAC", "MP3 Audiobook"],
    ["Mara Ellison - The Long Harbor (Audiobook)", "Unstated Audiobook"],
    ["Mara Ellison - The Long Harbor (ebook)", "Unstated Ebook"],
    ["Mara Ellison - The Long Harbor (ebook) fb2", null],
  ])("reads %s as %s", (title, expected) => {
    const { quality } = parseBookRelease(title, { size: 5 * MB, categories: [] });
    expect(quality === null ? null : `${quality.resolution} ${quality.source}`).toBe(expected);
  });

  test("the ladders", () => {
    expect(EBOOK_QUALITIES.map((q) => q.resolution)).toEqual([
      "EPUB",
      "AZW3",
      "MOBI",
      "PDF",
      "Unstated",
    ]);
    expect(AUDIOBOOK_QUALITIES.map((q) => q.resolution)).toEqual([
      "M4B",
      "MP3",
      "FLAC",
      "Unstated",
    ]);
  });

  test("parses a quality name", () => {
    expect(parseBookQuality("epub ebook")).toEqual({ resolution: "EPUB", source: "Ebook" });
    expect(parseBookQuality("EPUB")).toBeNull();
  });
});

describe("search queries", () => {
  test("author and title, then the title", () => {
    expect(bookSearchQueries(guards)).toEqual(["Pratchett Guards Guards", "Guards Guards"]);
    expect(bookSearchQueries(madonna)).toEqual([
      "Ali Kürk Mantolu Madonna",
      "Kürk Mantolu Madonna",
    ]);
  });
});
