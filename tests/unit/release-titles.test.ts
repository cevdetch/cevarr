import { describe, expect, test } from "bun:test";
import type { Release } from "../../src/core/indexers/types";
import type { ItemRow } from "../../src/core/library/repository";
import type { LibraryModule } from "../../src/core/libraries";
import { judgeTitle, matchMovie, normalizeTitle } from "../../src/core/releases/matcher";
import type { TitleMatch } from "../../src/core/releases/matcher";

function item(title: string, year: number, module: LibraryModule): ItemRow {
  return {
    id: 1,
    module,
    type: module === "tv" ? "series" : "movie",
    title,
    sortTitle: title,
    year,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
    originalLanguage: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function release(title: string): Release {
  return {
    title,
    indexer: "x",
    link: "l",
    infohash: null,
    leechers: 0,
    category: null,
    guid: null,
    seeders: 1,
    peers: 0,
    publishDate: null,
    size: 1,
  };
}

/** The item, the release names that are it, and those that are not. */
type Row = readonly [string, number, readonly string[], readonly string[]];

const FILMS: readonly Row[] = [
  [
    "Aliens",
    1986,
    ["Aliens.Directors.Cut.1986.1080p.BluRay.x264-GRP", "Aliens.Director's.Cut.1986"],
    ["Alien.1979.1080p", "Aliens.vs.Predator.2004.1080p"],
  ],
  [
    "Titanic",
    1997,
    ["Titanic.REMASTERED.1997.2160p.BluRay", "Titanic.25th.Anniversary.Edition.1997.1080p"],
    ["Titanic.II.2010.720p"],
  ],
  [
    "Dune",
    2021,
    ["Dune.IMAX.2021.1080p.WEB-DL", "Dune.2021.1080p", "Dune.1080p.BluRay"],
    ["Dune.Part.Two.2024.1080p", "Dune.Part.Two.1080p"],
  ],
  [
    "Heat",
    1995,
    ["Heat.PROPER.1995.720p", "Heat.1995.REPACK.1080p", "Heat.1996.1080p", "The.Heat.1995.1080p"],
    ["The.Heat.2013.1080p.BluRay", "Heat.Wave.1995"],
  ],
  [
    "The Two Towers",
    2002,
    ["The.Two.Towers.EXTENDED.2002.1080p", "Two.Towers.2003.720p"],
    ["The.Two.Towers.of.London.2002"],
  ],
  [
    "Blade Runner",
    1982,
    ["Blade.Runner.The.Final.Cut.1982.2160p", "Blade.Runner.Theatrical.Cut.1982"],
    ["Blade.Runner.Black.Lotus.1080p"],
  ],
  [
    "Blade Runner 2049",
    2017,
    ["Blade.Runner.2049.1080p.BluRay", "Blade.Runner.2049.2017.1080p"],
    [],
  ],
  [
    "Up",
    2009,
    ["Up.1080p.BluRay.x264-GRP", "Up.2009.720p", "Up.REPACK-GRP"],
    ["Upgrade.1080p.BluRay", "Up.in.the.Air.1080p"],
  ],
  ["Her", 2013, ["Her.720p.WEBRip", "Her.MULTi.1080p"], ["Hereditary.1080p", "Her.Smell.1080p"]],
  [
    "Alien",
    1979,
    ["Alien.DC.1979.1080p", "Alien.Remastered.BluRay"],
    ["Alien.Romulus.1080p.WEB-DL", "Alien.3.1080p"],
  ],
  ["It", 2017, ["It.2017.1080p", "It.HDRip.XviD"], ["It.Follows.1080p", "It.Chapter.Two.1080p"]],
  [
    "Cars",
    2006,
    [
      "Cars.BDRip.x264",
      "Cars.TURKISH.DUBBED.1080p",
      "Cars.TR.DUBLAJ.1080p",
      "Cars.Turkce.Dublaj",
      "Cars.Türkçe.Altyazılı.1080p",
      "Cars.DUAL.AUDIO",
      "Cars.DUTCH",
      "Cars.NORDiC",
      "Cars.SweSub.BD.1080p",
    ],
    ["Cars.2.1080p.BluRay", "Cars.3"],
  ],
  ["Frozen", 2013, ["Frozen.German.DL.1080p"], ["Frozen.II.1080p", "Frozen.II.2019.1080p"]],
  [
    "Frozen II",
    2019,
    ["Frozen.2.2019.1080p", "Frozen.II.1080p"],
    ["Frozen.2013.1080p", "Frozen.III.1080p"],
  ],
  [
    "Dune: Part Two",
    2024,
    ["Dune.Part.2.2024.1080p", "Dune.Part.II.1080p"],
    ["Dune.Part.One.2024", "Dune.Part.2024.1080p"],
  ],
  ["Kill Bill: Vol. 2", 2004, ["Kill.Bill.Vol.II.2004.1080p"], ["Kill.Bill.Vol.1.2003.1080p"]],
  ["Rocky V", 1990, ["Rocky.5.1990.1080p"], ["Rocky.1976.1080p", "Rocky.IV.1985.1080p"]],
  ["Kış Uykusu", 2014, ["Kis.Uykusu.2014.1080p", "Kış.Uykusu.2014"], ["Kis.Masali.2014"]],
  ["Æon Flux", 2005, ["Aeon.Flux.2005.1080p"], []],
  ["Œdipus Rex", 1967, ["Oedipus.Rex.1967"], []],
  ["Død snø", 2009, ["Dod.Sno.2009.1080p"], []],
  ["Die große Stille", 2005, ["Die.grosse.Stille.2005"], []],
  [
    "Ocean's Eleven",
    2001,
    ["Oceans.Eleven.2001.1080p", "Oceans.11.2001.1080p"],
    ["Oceans.Twelve.2004"],
  ],
  [
    "Spider-Man",
    2002,
    ["Spider-Man.1080p.BluRay", "Spiderman.2002"],
    ["Spider-Man.No.Way.Home.1080p"],
  ],
  ["The Final Cut", 2004, ["The.Final.Cut.2004.1080p", "The.Final.Cut.1080p"], []],
  ["Step Up", 2006, ["Step.Up.3D.2006.1080p"], ["Step.Up.3D.2010.1080p"]],
  ["Saw", 2004, ["Saw.2004.1080p"], ["Saw.3D.2010.1080p"]],
  ["The Wedding", 2012, ["The.Wedding.Anniversary.2013"], ["The.Wedding.Anniversary.2017"]],
  ["Washington", 1984, ["Washington.DC.1985.1080p"], ["Washington.DC.2019.1080p"]],
];

const SERIES: readonly Row[] = [
  [
    "Dexter",
    2006,
    ["Dexter.S01E01.1080p", "Dexter.Complete.Series.1080p", "Dexter.1080p.WEB-DL"],
    ["Dexter.Original.Sin.1080p", "Dexter.Original.Sin.S01E01"],
  ],
  [
    "NCIS",
    2003,
    ["NCIS.S01.720p", "NCIS.720p.HDTV"],
    ["NCIS.Los.Angeles.720p", "NCIS.Los.Angeles.S01E01"],
  ],
  [
    "House",
    2004,
    ["House.S02E03.720p", "House.2004.03.15.720p"],
    ["House.of.the.Dragon.2022.03.15.1080p", "House.of.Cards.1080p"],
  ],
  [
    "Game of Thrones",
    2011,
    [
      "Game of Thrones - The Complete First Season",
      "Game.of.Thrones.The.Complete.Second.Season.1080p",
      "Game of Thrones Season 1",
    ],
    ["Game of Silence - The Complete First Season"],
  ],
  ["The Office", 2005, ["The.Office.US.S01E01", "Office.2005.S01E01"], ["Office.2019.S01E01"]],
  [
    "One Piece",
    1999,
    ["[SubsPlease] One Piece - 1071 (1080p) [ABCD1234]"],
    ["One Piece Film Red 1080p"],
  ],
  [
    "The Daily Show",
    1996,
    ["The.Daily.Show.2024.03.15.Jon.Stewart.720p"],
    ["The.Daily.Show.Correspondents.720p", "The.Daily.Show.2005.Correspondents.720p"],
  ],
  [
    "Frieren",
    2023,
    [
      "[Grp]_Frieren_-_05_[1080p]",
      "[Grp] Frieren (01-28) [1080p]",
      "Frieren - 01-28",
      "Frieren [BD 1080p]",
      "Frieren 05v2 [1080p]",
    ],
    ["Frieren.Beyond.1080p", "Frieren.2.1080p"],
  ],
  ["One Piece", 1999, ["[Grp] One Piece 1071 [1080p]"], []],
];

/** Names that start with the title and go on with words nothing is known of. */
const UNSURE = new Set([
  "Dune.Part.Two.1080p",
  "Up.in.the.Air.1080p",
  "Her.Smell.1080p",
  "Alien.Romulus.1080p.WEB-DL",
  "Alien.3.1080p",
  "It.Follows.1080p",
  "It.Chapter.Two.1080p",
  "Cars.2.1080p.BluRay",
  "Cars.3",
  "Frozen.II.1080p",
  "Blade.Runner.Black.Lotus.1080p",
  "Spider-Man.No.Way.Home.1080p",
  "Dexter.Original.Sin.1080p",
  "NCIS.Los.Angeles.720p",
  "House.of.Cards.1080p",
  "One Piece Film Red 1080p",
  "The.Daily.Show.Correspondents.720p",
  "Frieren.Beyond.1080p",
  "Frieren.2.1080p",
]);

interface Case {
  readonly module: LibraryModule;
  readonly title: string;
  readonly year: number;
  readonly name: string;
  readonly expected: TitleMatch;
}

function verdictFor(name: string, right: readonly string[]): TitleMatch {
  if (right.includes(name)) {
    return "named";
  }
  return UNSURE.has(name) ? "maybe" : "other";
}

function cases(rows: readonly Row[], module: LibraryModule): Case[] {
  return rows.flatMap(([title, year, right, wrong]) =>
    [...right, ...wrong].map((name) => ({
      module,
      title,
      year,
      name,
      expected: verdictFor(name, right),
    })),
  );
}

describe("the title of a release in a manual search", () => {
  test.each([...cases(FILMS, "movies"), ...cases(SERIES, "tv")])(
    "$title ($year): $name is $expected",
    ({ module, title, year, name, expected }) => {
      const found = judgeTitle(release(name), item(title, year, module), {
        titles: [title],
        module,
      });
      expect(found).toBe(expected);
    },
  );
});

describe("folded letters", () => {
  test("compare equal to their plain spelling, also for an automatic match", () => {
    expect(normalizeTitle("Kış Æ Œ Ø ß ẞ")).toBe("kisaeoeossss");
    expect(matchMovie(item("Kış Uykusu", 2014, "movies"), release("Kis.Uykusu.2014.1080p"))).toBe(
      true,
    );
  });

  test("numerals are not folded for an automatic match", () => {
    expect(matchMovie(item("Frozen II", 2019, "movies"), release("Frozen.2.2019.1080p"))).toBe(
      false,
    );
  });
});
