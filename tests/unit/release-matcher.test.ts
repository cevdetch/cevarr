import { describe, expect, test } from "bun:test";
import type { ItemRow, EpisodeRow } from "../../src/core/library/repository";
import type { Release } from "../../src/core/indexers/types";
import {
  normalizeTitle,
  parseSeasonEpisode,
  matchMovie,
  matchTvRelease,
  matchRelease,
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
    status: "wanted",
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

describe("parseSeasonEpisode", () => {
  test("finds SxE anywhere in the title", () => {
    expect(parseSeasonEpisode("Show.Name.S01E02")).toEqual({ season: 1, episode: 2 });
    expect(parseSeasonEpisode("S03E04 Title")).toEqual({ season: 3, episode: 4 });
    expect(parseSeasonEpisode("no numbers here")).toEqual({ season: null, episode: null });
  });
});

describe("matchMovie", () => {
  const movie = item({ id: 1, title: "Inception", year: 2010, module: "movies", type: "movie" });

  test("matches normalized title substring", () => {
    expect(
      matchMovie(movie, release({ title: "Inception.2010.1080p", indexer: "x", link: "l" })),
    ).toBe(true);
  });

  test("rejects wrong year", () => {
    expect(
      matchMovie(movie, release({ title: "Inception.2015.1080p", indexer: "x", link: "l" })),
    ).toBe(false);
  });

  test("accepts unknown release year when item year known", () => {
    expect(matchMovie(movie, release({ title: "Inception.1080p", indexer: "x", link: "l" }))).toBe(
      true,
    );
  });

  test("accepts any year when item year unknown", () => {
    const noYear = item({ id: 2, title: "Foo", year: null, module: "movies", type: "movie" });
    expect(matchMovie(noYear, release({ title: "Foo.1999", indexer: "x", link: "l" }))).toBe(true);
  });
});

describe("matchTvRelease", () => {
  const show = item({ id: 10, title: "The Show", year: null, module: "tv", type: "series" });

  test("requires SxE coordinates", () => {
    expect(
      matchTvRelease(release({ title: "The Show 1080p", indexer: "x", link: "l" }), [show]),
    ).toBeNull();
  });

  test("matches normalized title substring with SxE", () => {
    const hit = matchTvRelease(
      release({ title: "The.Show.S02E03.1080p", indexer: "x", link: "l" }),
      [show],
    );
    expect(hit?.id).toBe(10);
  });
});

describe("matchRelease", () => {
  const movie = item({ id: 1, title: "Inception", year: 2010, module: "movies", type: "movie" });
  const show = item({ id: 10, title: "The Show", year: null, module: "tv", type: "series" });

  test("dispatches to movie matching", () => {
    const hit = matchRelease(
      release({ title: "Inception.2010", indexer: "x", link: "l" }),
      [movie],
      "movies",
    );
    expect(hit?.id).toBe(1);
  });

  test("dispatches to tv matching", () => {
    const hit = matchRelease(
      release({ title: "The.Show.S01E01", indexer: "x", link: "l" }),
      [show],
      "tv",
    );
    expect(hit?.id).toBe(10);
  });
});

describe("sameEpisode", () => {
  test("matches same SxE", () => {
    expect(
      sameEpisode("Show.S01E01", release({ title: "Show.S01E01", indexer: "x", link: "l" })),
    ).toBe(true);
  });
  test("rejects different SxE", () => {
    expect(
      sameEpisode("Show.S01E01", release({ title: "Show.S01E02", indexer: "x", link: "l" })),
    ).toBe(false);
  });
  test("treats missing coordinates as same", () => {
    expect(sameEpisode("Show", release({ title: "Show.S01E01", indexer: "x", link: "l" }))).toBe(
      true,
    );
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
    expect(
      translateEpisode({ episodes, seasonNumbers: seasons, releaseSeason: 1, releaseEpisode: 9 }),
    ).toBeNull();
  });
});
