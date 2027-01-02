import { describe, expect, test } from "bun:test";
import type { EpisodeRow, ItemRow } from "../../src/core/library/repository";
import type { Release } from "../../src/core/indexers/types";
import {
  matchMovie,
  matchRelease,
  matchReplacement,
  matchTvRelease,
  normalizeTitle,
  sameEpisode,
  translateEpisode,
} from "../../src/core/releases/matcher";

function item(options: {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly module: string;
  readonly type: string;
}): ItemRow {
  return {
    id: options.id,
    module: options.module,
    type: options.type,
    title: options.title,
    sortTitle: options.title,
    year: options.year,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: String(options.id),
    monitor: true,
    rootFolderId: null,
    folderPath: "",
    originalLanguage: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function release(options: {
  readonly title: string;
  readonly indexer: string;
  readonly link: string | null;
  readonly guid?: string | null;
  readonly seeders?: number;
  readonly peers?: number;
  readonly publishDate?: string | null;
  readonly size?: number;
}): Release {
  return {
    title: options.title,
    indexer: options.indexer,
    link: options.link,
    infohash: null,
    leechers: 0,
    category: null,
    guid: options.guid ?? null,
    seeders: options.seeders ?? 0,
    peers: options.peers ?? 0,
    publishDate: options.publishDate ?? null,
    size: options.size ?? 0,
  };
}

describe("normalizeTitle", () => {
  test("lowercases and strips non-alphanumerics", () => {
    expect(normalizeTitle("The.Show.S01E01.1080p")).toBe("theshows01e011080p");
    expect(normalizeTitle("Some Movie (2020)")).toBe("somemovie2020");
  });
});

describe("matchMovie", () => {
  const movie = item({ id: 1, title: "Inception", year: 2010, module: "movies", type: "movie" });

  test("matches normalized title substring", () => {
    expect(matchMovie(movie, release({ title: "Inception.2010.1080p", indexer: "x", link: "l" }))).toBe(true);
  });

  test("rejects wrong year", () => {
    expect(matchMovie(movie, release({ title: "Inception.2015.1080p", indexer: "x", link: "l" }))).toBe(false);
  });

  test("accepts unknown release year when item year known", () => {
    expect(matchMovie(movie, release({ title: "Inception.1080p", indexer: "x", link: "l" }))).toBe(true);
  });

  test("accepts any year when item year unknown", () => {
    const noYear = item({ id: 2, title: "Foo", year: null, module: "movies", type: "movie" });
    expect(matchMovie(noYear, release({ title: "Foo.1999", indexer: "x", link: "l" }))).toBe(true);
  });
});

describe("matchTvRelease", () => {
  const show = item({ id: 10, title: "The Show", year: null, module: "tv", type: "series" });

  test("requires SxE coordinates", () => {
    expect(matchTvRelease(release({ title: "The Show 1080p", indexer: "x", link: "l" }), [show])).toBeNull();
  });

  test("matches normalized title substring with SxE", () => {
    const hit = matchTvRelease(release({ title: "The.Show.S02E03.1080p", indexer: "x", link: "l" }), [show]);
    expect(hit?.id).toBe(10);
  });
});

const named = (title: string): Release => release({ title, indexer: "x", link: "l" });
const movieItem = (title: string, year: number | null): ItemRow =>
  item({ id: 1, title, year, module: "movies", type: "movie" });
const seriesItem = (title: string, year: number | null = null): ItemRow =>
  item({ id: 1, title, year, module: "tv", type: "series" });

describe("title matching", () => {
  test.each([
    ["Up", 2009, "Up.2009.1080p.BluRay.x264-GRP", true],
    ["Up", 2009, "Up.in.the.Air.2009.1080p.BluRay.x264-GRP", false],
    ["Up", 2009, "Coup.2009.1080p.BluRay.x264-GRP", false],
    ["Blade Runner 2049", 2017, "Blade.Runner.2049.2017.2160p.BluRay-GRP", true],
    ["1917", 2019, "1917.2019.1080p.WEB-DL-GRP", true],
    ["Amélie", 2001, "Amelie.2001.1080p.BluRay-GRP", true],
    ["Fast & Furious", 2009, "Fast.and.Furious.2009.1080p.BluRay-GRP", true],
    ["Spirited Away", 2001, "[Group] Spirited Away (2001) [1080p]", true],
    ["千と千尋", 2001, "Some.Other.Film.2001.1080p.BluRay-GRP", false],
  ])("movie %s (%i) against %s: %p", (...[title, year, name, expected]) => {
    expect(matchMovie(movieItem(title, year), named(name))).toBe(expected);
  });

  test.each([
    ["Dark", null, "Dark.S01E01.1080p.WEB-DL-GRP", true],
    ["Dark", null, "Dark.Matter.S01E01.1080p.WEB-DL-GRP", false],
    ["Dark", null, "After.Dark.S01E01.1080p.WEB-DL-GRP", false],
    ["Ghosts", 2021, "Ghosts.2021.S01E01.1080p.WEB-DL-GRP", true],
    ["Ghosts", 2021, "Ghosts.2019.S01E01.1080p.WEB-DL-GRP", false],
    ["Shameless", null, "Shameless.US.S01E01.1080p.WEB-DL-GRP", true],
    ["進撃の巨人", null, "Any.Show.S01E01.1080p.WEB-DL-GRP", false],
  ])("series %s (%p) against %s: %p", (...[title, year, name, expected]) => {
    expect(matchTvRelease(named(name), [seriesItem(title, year)]) !== null).toBe(expected);
  });

  test("a replacement for an episode comes from the same series", () => {
    const failed = "Dark.S01E01.1080p.WEB-DL-GRP";
    const target = seriesItem("Dark");

    expect(matchReplacement(target, failed, named("Dark.S01E01.720p.WEB-DL-GRP"))).toBe(true);
    expect(matchReplacement(target, failed, named("Lost.S01E01.720p.WEB-DL-GRP"))).toBe(false);
    expect(matchReplacement(target, failed, named("Dark.S01E02.720p.WEB-DL-GRP"))).toBe(false);
  });
});

describe("matchRelease", () => {
  const movie = item({ id: 1, title: "Inception", year: 2010, module: "movies", type: "movie" });
  const show = item({ id: 10, title: "The Show", year: null, module: "tv", type: "series" });

  test("dispatches to movie matching", () => {
    const hit = matchRelease(release({ title: "Inception.2010", indexer: "x", link: "l" }), [movie], "movies");
    expect(hit?.id).toBe(1);
  });

  test("dispatches to tv matching", () => {
    const hit = matchRelease(release({ title: "The.Show.S01E01", indexer: "x", link: "l" }), [show], "tv");
    expect(hit?.id).toBe(10);
  });
});

describe("sameEpisode", () => {
  test("matches same SxE", () => {
    expect(sameEpisode("Show.S01E01", release({ title: "Show.S01E01", indexer: "x", link: "l" }))).toBe(true);
  });
  test("rejects different SxE", () => {
    expect(sameEpisode("Show.S01E01", release({ title: "Show.S01E02", indexer: "x", link: "l" }))).toBe(false);
  });
  test("treats missing coordinates as same", () => {
    expect(sameEpisode("Show", release({ title: "Show.S01E01", indexer: "x", link: "l" }))).toBe(true);
  });
});

describe("translateEpisode", () => {
  const episodes = [
    {
      id: 101,
      seriesId: 1,
      seasonId: 1,
      episodeNumber: 1,
      title: "S1E1",
      tvdbSeasonNumber: 1,
      tvdbEpisodeNumber: 1,
    },
    {
      id: 102,
      seriesId: 1,
      seasonId: 1,
      episodeNumber: 2,
      title: "S1E2",
      tvdbSeasonNumber: null,
      tvdbEpisodeNumber: null,
    },
  ] as EpisodeRow[];
  const seasons = new Map([[1, 1]]);

  test("translates TVDB coordinates to mapped TMDB episode", () => {
    const hit = translateEpisode({
      episodes,
      seasonNumbers: seasons,
      releaseSeason: 1,
      releaseEpisode: 1,
    });
    expect(hit?.id).toBe(101);
  });
  test("falls back to identity when unmapped", () => {
    const hit = translateEpisode({
      episodes,
      seasonNumbers: seasons,
      releaseSeason: 1,
      releaseEpisode: 2,
    });
    expect(hit?.id).toBe(102);
  });
  test("returns null when neither resolves", () => {
    expect(translateEpisode({ episodes, seasonNumbers: seasons, releaseSeason: 1, releaseEpisode: 9 })).toBeNull();
  });
  test("never matches season 0 (specials) by number alone", () => {
    const withSpecial = [
      ...episodes,
      {
        id: 100,
        seriesId: 1,
        seasonId: 0,
        episodeNumber: 1,
        title: "Christmas Special",
        tvdbSeasonNumber: 0,
        tvdbEpisodeNumber: 1,
      },
    ] as EpisodeRow[];
    const allSeasons = new Map([
      [0, 0],
      [1, 1],
    ]);
    expect(
      translateEpisode({ episodes: withSpecial, seasonNumbers: allSeasons, releaseSeason: 0, releaseEpisode: 1 }),
    ).toBeNull();
  });
});
