import { describe, expect, test } from "bun:test";
import {
  countedNumbers,
  countedReadings,
  countedSeries,
  numberedEpisodes,
  seasonsSpanned,
} from "../../src/core/releases/numbered-episodes";

function numbers(
  name: string,
  title: string,
  { others = [], year = null }: { readonly others?: readonly string[]; readonly year?: number | null } = {},
): string {
  const counted = countedSeries({ module: "anime", title, year }, others);
  const found = counted === null ? [] : countedNumbers(countedReadings(name), counted);
  const [first, ...more] = found;
  return more.length === 0 ? String(first ?? "none") : `${String(first)} to ${String(more.at(-1))}`;
}

describe("absolute numbers of a release name", () => {
  test.each([
    ["[SubsPlease] One Piece - 1071 (1080p) [5A1E05B2].mkv", "One Piece", "1071"],
    ["[Erai-raws] One Piece - 12v2 [1080p][Multiple Subtitle]", "One Piece", "12"],
    ["One_Piece_-_1071_[720p]", "One Piece", "1071"],
    ["One.Piece.1071.1080p.WEB.H264-GROUP", "One Piece", "1071"],
    ["One Piece E1071 1080p", "One Piece", "1071"],
    ["One Piece Episode 5 720p", "One Piece", "5"],
    ["[Group][Tag] One Piece [05][1080p]", "One Piece", "5"],
    ["[Group] Frieren - 01-12 [BD 1080p]", "Frieren", "1 to 12"],
    ["[Group] Frieren (01-28) (1080p)", "Frieren", "1 to 28"],
    ["[Group] Frieren [01 ~ 28] [Batch]", "Frieren", "1 to 28"],
    ["[Group] Frieren 13-24 1080p", "Frieren", "13 to 24"],
    ["[Group] Frieren - 12 - 1080p", "Frieren", "12"],
    ["[Group] Mob Psycho 100 - 05 [1080p]", "Mob Psycho 100", "5"],
    ["[Group] 86 - 05 [1080p]", "86", "5"],
    ["[Group] Hunter x Hunter (2011) - 100 [720p]", "Hunter x Hunter", "100"],
    ["[Group] Haikyu!! - 05 [720p]", "Haikyu!!", "5"],
  ])("%s", (name, title, expected) => {
    expect(numbers(name, title)).toBe(expected);
  });

  test.each([
    ["a year", "One Piece 1999 1080p", "One Piece"],
    ["a year after a dash", "One Piece - 1999 [BD]", "One Piece"],
    ["two years", "One Piece (1999-2024) 1080p", "One Piece"],
    ["a resolution", "One Piece 1080 WEB", "One Piece"],
    ["a resolution with its letter", "One Piece - 1080p", "One Piece"],
    ["the bit depth", "One Piece 10bit", "One Piece"],
    ["a season behind it", "One Piece - 05 (S2)", "One Piece"],
    ["an ordinal season", "Frieren 2nd Season - 05 [1080p]", "Frieren"],
    ["a sequel", "Frieren 2 - 05 [1080p]", "Frieren"],
    ["a sequel without an episode", "Overlord 2 1080p", "Overlord"],
    ["a sequel in Roman numerals", "Overlord II - 05 [1080p]", "Overlord"],
    ["a sequel told by a mark", "Gintama' - 05 [1080p]", "Gintama"],
    ["a sequel told by one more mark", "K-On!! - 05 [1080p]", "K-On!"],
    ["a number of the title", "Mob Psycho 100 1080p", "Mob Psycho 100"],
    ["another series", "Mob Psycho 100 1080p", "Naruto"],
    ["half an episode", "Frieren - 12.5 [1080p]", "Frieren"],
    ["a range written with spaces", "Frieren - 01 - 12 [1080p]", "Frieren"],
    ["two episodes", "Frieren - 01+02 [1080p]", "Frieren"],
    ["a special", "Frieren - 01 OVA [1080p]", "Frieren"],
    ["an opening", "Frieren - NCOP 01 [1080p]", "Frieren"],
  ])("are not read from %s", (_, name, title) => {
    expect(numbers(name, title)).toBe("none");
  });

  test("1080 is an episode where the resolution is given as well", () => {
    expect(numbers("One Piece 1080 1080p WEB", "One Piece")).toBe("1080");
    expect(numbers("One Piece - 1080 [720p]", "One Piece")).toBe("1080");
  });

  test("another title counts, unless it is that of a later season", () => {
    const others = ["Shingeki no Kyojin", "Shingeki no Kyojin: The Final Season", "Attack on Titan: Junior High"];

    expect(numbers("[Group] Shingeki no Kyojin - 05", "Attack on Titan", { others })).toBe("5");
    expect(numbers("[Group] Shingeki no Kyojin The Final Season - 05", "Attack on Titan", { others })).toBe("none");
    expect(numbers("[Group] Attack on Titan Junior High - 05", "Attack on Titan", { others })).toBe("none");
  });

  test("the year of a series has to be its own", () => {
    expect(numbers("Hunter x Hunter (1999) - 05", "Hunter x Hunter", { year: 2011 })).toBe("none");
    expect(numbers("Hunter x Hunter (2011) - 05", "Hunter x Hunter", { year: 2011 })).toBe("5");
  });

  test("a season and episode come first, and TV never counts", () => {
    const counted = countedSeries({ module: "anime", title: "Frieren", year: null }, []);

    expect(numberedEpisodes("Frieren - S01E05 - 1080p", counted)).toEqual({ season: 1, episodes: [5] });
    expect(countedSeries({ module: "tv", title: "Frieren", year: null }, [])).toBeNull();
    expect(numberedEpisodes("Frieren - 05", null)).toBeNull();
  });

  test("the episode after a season is not the last of several seasons", () => {
    const counted = countedSeries({ module: "anime", title: "Frieren", year: null }, []);

    expect(seasonsSpanned("[Group] Frieren S2 - 05", counted)).toBeNull();
    expect(seasonsSpanned("Frieren S01-S02", counted)).toEqual([1, 2]);
    expect(seasonsSpanned("Show S2 - 05", null)).toEqual([2, 5]);
  });
});
