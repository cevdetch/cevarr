import { describe, expect, test } from "bun:test";
import type { TvdbEpisode } from "../../src/core/metadata/tvdb";
import type { EpisodeDetails } from "../../src/core/metadata/types";
import { absoluteNumbers, matchTvdbEpisodes, translateEpisode } from "../../src/core/metadata/mapping";
import type { EpisodeRow } from "../../src/core/library/repository";

function tmdbEpisode(options: {
  readonly season: number;
  readonly episode: number;
  readonly airDate: string | null;
}): EpisodeDetails {
  return {
    seasonNumber: options.season,
    episodeNumber: options.episode,
    title: `S${options.season}E${options.episode}`,
    airDate: options.airDate,
    runtime: null,
    overview: "",
    stillPath: "",
  };
}

function tvdbEpisode(options: {
  readonly id: number;
  readonly season: number;
  readonly episode: number;
  readonly airDate: string | null;
}): TvdbEpisode {
  return {
    id: options.id,
    seasonNumber: options.season,
    episodeNumber: options.episode,
    absoluteNumber: null,
    title: `T${options.id}`,
    airDate: options.airDate,
  };
}

describe("matchTvdbEpisodes", () => {
  test("identity numbering matches by air date", () => {
    const tmdb = [
      tmdbEpisode({ season: 1, episode: 1, airDate: "2020-01-01" }),
      tmdbEpisode({ season: 1, episode: 2, airDate: "2020-01-08" }),
    ];
    const tvdb = [
      tvdbEpisode({ id: 101, season: 1, episode: 1, airDate: "2020-01-01" }),
      tvdbEpisode({ id: 102, season: 1, episode: 2, airDate: "2020-01-08" }),
    ];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    expect(mapping.get("1:1")?.id).toBe(101);
    expect(mapping.get("1:2")?.id).toBe(102);
  });

  test("a split season maps by air date, not numbers", () => {
    // TMDB counts S1 as 4 episodes; TVDB splits the double premiere into two,
    // shifting every later TVDB number by one.
    const tmdb = [
      tmdbEpisode({ season: 1, episode: 1, airDate: "2020-01-01" }),
      tmdbEpisode({ season: 1, episode: 2, airDate: "2020-01-08" }),
      tmdbEpisode({ season: 1, episode: 3, airDate: "2020-01-15" }),
    ];
    const tvdb = [
      tvdbEpisode({ id: 201, season: 1, episode: 1, airDate: "2020-01-01" }),
      tvdbEpisode({ id: 202, season: 1, episode: 2, airDate: "2020-01-01" }),
      tvdbEpisode({ id: 203, season: 1, episode: 3, airDate: "2020-01-08" }),
      tvdbEpisode({ id: 204, season: 1, episode: 4, airDate: "2020-01-15" }),
    ];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    // 2020-01-01 has two TVDB candidates for TMDB 1:1: the nearer number wins.
    expect(mapping.get("1:1")?.id).toBe(201);
    expect(mapping.get("1:2")?.id).toBe(203);
    expect(mapping.get("1:3")?.id).toBe(204);
  });

  test("falls back to numbers when air dates are missing", () => {
    const tmdb = [
      tmdbEpisode({ season: 1, episode: 1, airDate: null }),
      tmdbEpisode({ season: 1, episode: 2, airDate: null }),
    ];
    const tvdb = [
      tvdbEpisode({ id: 301, season: 1, episode: 1, airDate: null }),
      tvdbEpisode({ id: 302, season: 1, episode: 2, airDate: null }),
    ];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    expect(mapping.get("1:1")?.id).toBe(301);
    expect(mapping.get("1:2")?.id).toBe(302);
  });

  test("unmatched TMDB episodes get no mapping", () => {
    const tmdb = [
      tmdbEpisode({ season: 1, episode: 1, airDate: "2020-01-01" }),
      tmdbEpisode({ season: 1, episode: 9, airDate: "2099-01-01" }),
    ];
    const tvdb = [tvdbEpisode({ id: 401, season: 1, episode: 1, airDate: "2020-01-01" })];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    expect(mapping.get("1:1")?.id).toBe(401);
    expect(mapping.has("1:9")).toBe(false);
  });

  test("specials (season 0) are ignored on both sides", () => {
    const tmdb = [
      tmdbEpisode({ season: 0, episode: 1, airDate: "2019-12-01" }),
      tmdbEpisode({ season: 1, episode: 1, airDate: "2020-01-01" }),
    ];
    const tvdb = [
      tvdbEpisode({ id: 501, season: 0, episode: 1, airDate: "2019-12-01" }),
      tvdbEpisode({ id: 502, season: 1, episode: 1, airDate: "2020-01-01" }),
    ];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    expect(mapping.size).toBe(1);
    expect(mapping.get("1:1")?.id).toBe(502);
  });

  test("a TVDB episode is claimed at most once", () => {
    // Two TMDB episodes share one air date (double episode): the first takes
    // the TVDB match; the second's number fallback points at the same taken
    // TVDB episode, so it stays unmapped rather than double-claiming.
    const tmdb = [
      tmdbEpisode({ season: 1, episode: 1, airDate: "2020-01-01" }),
      tmdbEpisode({ season: 1, episode: 2, airDate: "2020-01-01" }),
    ];
    const tvdb = [tvdbEpisode({ id: 601, season: 1, episode: 1, airDate: "2020-01-01" })];
    const mapping = matchTvdbEpisodes(tmdb, tvdb);
    expect(mapping.get("1:1")?.id).toBe(601);
    expect(mapping.has("1:2")).toBe(false);
  });
});

function regular(season: number, ...episodes: readonly number[]): EpisodeDetails[] {
  return episodes.map((episode) => tmdbEpisode({ season, episode, airDate: null }));
}

describe("absoluteNumbers", () => {
  test("counts on across seasons that are numbered from 1", () => {
    const numbers = absoluteNumbers([...regular(2, 1, 2), ...regular(0, 1), ...regular(1, 1, 2, 3)], new Map());
    expect([...numbers]).toEqual([
      ["1:1", 1],
      ["1:2", 2],
      ["1:3", 3],
      ["2:1", 4],
      ["2:2", 5],
    ]);
  });

  test("keeps the numbers of seasons that are numbered straight through", () => {
    const numbers = absoluteNumbers([...regular(1, 1, 2, 3), ...regular(2, 4, 5)], new Map());
    expect([...numbers]).toEqual([
      ["1:1", 1],
      ["1:2", 2],
      ["1:3", 3],
      ["2:4", 4],
      ["2:5", 5],
    ]);
  });

  test("a given number wins, and the episodes after it count on from there", () => {
    const numbers = absoluteNumbers(
      regular(1, 1, 2, 3, 4),
      new Map([
        ["1:1", 1],
        ["1:2", 3],
      ]),
    );
    expect([...numbers.values()]).toEqual([1, 3, 4, 5]);
  });

  test("never gives one number to two episodes", () => {
    const numbers = absoluteNumbers(
      regular(1, 1, 2, 3),
      new Map([
        ["1:1", 1],
        ["1:3", 2],
      ]),
    );
    expect([...numbers]).toEqual([
      ["1:1", 1],
      ["1:3", 2],
    ]);
  });
});

function storedEpisode(options: {
  readonly season: number;
  readonly episode: number;
  readonly tvdbSeason: number | null;
  readonly tvdbEpisode: number | null;
}): EpisodeRow {
  return {
    id: options.season * 100 + options.episode,
    seriesId: 42,
    seasonId: options.season,
    episodeNumber: options.episode,
    absoluteNumber: null,
    title: `S${options.season}E${options.episode}`,
    airDate: null,
    runtime: null,
    overview: "",
    stillPath: "",
    monitored: true,
    tvdbSeasonNumber: options.tvdbSeason,
    tvdbEpisodeNumber: options.tvdbEpisode,
    tvdbEpisodeId: null,
  };
}

describe("translateEpisode", () => {
  const episodes: EpisodeRow[] = [
    // TVDB S1E1 -> TMDB S1E1, TVDB S1E3 -> TMDB S1E2 (split premiere).
    storedEpisode({ season: 1, episode: 1, tvdbSeason: 1, tvdbEpisode: 1 }),
    storedEpisode({ season: 1, episode: 2, tvdbSeason: 1, tvdbEpisode: 3 }),
    storedEpisode({ season: 1, episode: 3, tvdbSeason: null, tvdbEpisode: null }),
  ];
  const seasons = new Map(episodes.map((episode) => [episode.seasonId, 1]));

  test("translates TVDB coordinates to the mapped TMDB episode", () => {
    const hit = translateEpisode({
      episodes,
      seasonNumbers: seasons,
      releaseSeason: 1,
      releaseEpisode: 3,
    });
    expect(hit?.episodeNumber).toBe(2);
    expect(hit?.id).toBe(episodes[1]?.id);
  });

  test("falls back to identity when the pair is unmapped", () => {
    // No episode carries tvdb (1,2); TMDB S1E2 exists, so identity wins.
    const hit = translateEpisode({
      episodes,
      seasonNumbers: seasons,
      releaseSeason: 1,
      releaseEpisode: 2,
    });
    expect(hit?.episodeNumber).toBe(2);
  });

  test("returns null when neither mapping nor identity resolves", () => {
    expect(translateEpisode({ episodes, seasonNumbers: seasons, releaseSeason: 1, releaseEpisode: 9 })).toBeNull();
    expect(translateEpisode({ episodes, seasonNumbers: seasons, releaseSeason: 9, releaseEpisode: 1 })).toBeNull();
    expect(
      translateEpisode({
        episodes: [],
        seasonNumbers: seasons,
        releaseSeason: 1,
        releaseEpisode: 1,
      }),
    ).toBeNull();
  });
});
