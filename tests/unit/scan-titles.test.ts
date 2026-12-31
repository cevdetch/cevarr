import { describe, expect, test } from "bun:test";
import { fileFacts } from "../../src/core/library/scan/place-files";
import type { FoundFile } from "../../src/core/library/scan/files";
import { matchTitle } from "../../src/core/library/scan/match";
import { groupTitles, titleIn } from "../../src/core/library/scan/titles";
import type { ScannedType } from "../../src/core/library/scan/titles";
import type { MetadataProvider, MovieSearchResult, SeriesSearchResult } from "../../src/core/metadata/types";

function file(relativePath: string): FoundFile {
  return { path: `/media/${relativePath}`, relativePath, size: 1 };
}

function titles(paths: readonly string[], type: ScannedType): readonly unknown[] {
  return groupTitles(
    paths.map((name) => file(name)),
    type,
  ).map(({ title, year, files }) => [title, year, files.length]);
}

async function unused(): Promise<never> {
  throw new Error("not asked");
}

function movie(id: string, title: string, year: number | null): MovieSearchResult {
  return { id, title, year, overview: "", posterPath: null };
}

function series(id: string, name: string, firstAirDate: string | null): SeriesSearchResult {
  return { id, name, firstAirDate, overview: "", posterPath: null };
}

function provider(movies: readonly MovieSearchResult[], shows: readonly SeriesSearchResult[] = []): MetadataProvider {
  return {
    searchMovies: async (_query, year) => movies.filter((entry) => year === undefined || entry.year === year),
    searchSeries: async () => [...shows],
    getMovie: unused,
    getSeries: unused,
    findById: unused,
    getSeasonEpisodes: unused,
    getSeriesExternalIds: unused,
    getMovieExternalIds: unused,
    getList: unused,
    getCollection: unused,
  };
}

describe("the title in a name", () => {
  test.each([
    ["The Matrix (1999)", "The Matrix", 1999],
    ["The.Matrix.1999.1080p.BluRay.x264-GROUP", "The Matrix", 1999],
    ["Blade Runner 2049 (2017) {tmdb-335984}", "Blade Runner 2049", 2017],
    ["Blade.Runner.2049.2160p.UHD.BluRay", "Blade Runner 2049", null],
    ["2012.2009.720p", "2012", 2009],
    ["1917", "1917", null],
    ["Spider-Man (2002)", "Spider-Man", 2002],
    ["Amélie [2001]", "Amélie", 2001],
    ["The Office (US)", "The Office (US)", null],
    ["Severance (2022) {tvdb-371980}", "Severance", 2022],
    ["Severance.S01.1080p.WEB-DL-NTb", "Severance", null],
    ["The Wire - S01E01 - The Target", "The Wire", null],
    ["Frieren [imdbid-tt22248376]", "Frieren", null],
    ["[Group] Frieren", "Frieren", null],
    ["4k", "4k", null],
  ])("%s", (name, title, year) => {
    expect(titleIn(name)).toMatchObject({ title, year });
  });
});

describe("files by title", () => {
  test("a movie goes by its file, or by its folder when only that has the year", () => {
    expect(
      titles(
        [
          "Heat (1995)/abc-heat.1080p.mkv",
          "Heat (1995)/Heat (1995) - 2160p.mkv",
          "Star Wars/Star Wars (1977).mkv",
          "Star Wars/The Empire Strikes Back (1980).mkv",
          "Up.mkv",
        ],
        "movie",
      ),
    ).toEqual([
      ["Heat", 1995, 2],
      ["Star Wars", 1977, 1],
      ["The Empire Strikes Back", 1980, 1],
      ["Up", null, 1],
    ]);
  });

  test("a series goes by its folder, and loose files by their own names", () => {
    expect(
      titles(
        [
          "Dark/Season 01/Dark - S01E01.mkv",
          "Dark/Season 02/Dark - S02E01.mkv",
          "Dark.S03.1080p.WEB-DL-NTb/dark.s03e01.mkv",
          "Lost.S01E01.mkv",
          "Lost.S01E02.mkv",
          "[Group] Frieren - 05 [1080p].mkv",
        ],
        "series",
      ),
    ).toEqual([
      ["Dark", null, 3],
      ["Lost", null, 2],
      ["Frieren", null, 1],
    ]);
  });
});

describe("a match", () => {
  test.each([
    { name: "Dune", year: 2021, id: "2", sure: true },
    { name: "Dune", year: 1984, id: "1", sure: true },
    // Without a year it can be either, and a near year is no proof.
    { name: "Dune", year: null, id: "1", sure: false },
    { name: "Dune", year: 2020, id: "1", sure: false },
    { name: "Dune Part One", year: 2021, id: "2", sure: false },
  ])("movie $name $year", async ({ name, year, id, sure }) => {
    const movies = [movie("1", "Dune", 1984), movie("2", "Dune", 2021)];

    expect(await matchTitle(provider(movies), "movie", { title: name, year })).toMatchObject({ providerId: id, sure });
  });

  test.each([
    { name: "Dark", year: null, id: "1", sure: true },
    { name: "Shameless", year: null, id: "3", sure: false },
    { name: "Shameless", year: 2011, id: "4", sure: true },
    { name: "Darker", year: null, id: "1", sure: false },
  ])("series $name $year", async ({ name, year, id, sure }) => {
    const shows = [
      series("1", "Dark", "2017-12-01"),
      series("2", "Dark Matter", "2015-06-12"),
      series("3", "Shameless", "2004-01-13"),
      series("4", "Shameless", "2011-01-09"),
    ];

    expect(await matchTitle(provider([], shows), "series", { title: name, year })).toMatchObject({
      providerId: id,
      sure,
    });
  });

  test("nothing found", async () => {
    expect(await matchTitle(provider([]), "movie", { title: "Nowhere", year: 1999 })).toBeNull();
  });
});

describe("what a file name tells", () => {
  test.each([
    {
      path: "Heat (1995)/Heat (1995) Bluray-1080p.x264-GROUP.mkv",
      type: "movie",
      facts: { quality: "1080p BluRay", codec: "H.264", hdr: null, releaseGroup: "GROUP" },
    },
    {
      path: "Dark.S01.1080p.WEB-DL.x265-NTb/dark.s01e01.mkv",
      type: "series",
      facts: { quality: "1080p WEB-DL", codec: "HEVC", hdr: null, releaseGroup: "NTb" },
    },
    // The title of a movie says nothing about its file.
    {
      path: "Cam (2018)/Cam (2018).mkv",
      type: "movie",
      facts: { quality: null, codec: null, hdr: null, releaseGroup: null },
    },
    { path: "Spider-Man.mkv", type: "movie", facts: { quality: null, codec: null, hdr: null, releaseGroup: null } },
    {
      path: "Frieren/[Judas] Frieren - 05.mkv",
      type: "series",
      facts: { quality: null, codec: null, hdr: null, releaseGroup: "Judas" },
    },
  ] as const)("$path", ({ path, type, facts }) => {
    expect(fileFacts(path, type)).toEqual(facts);
  });
});
