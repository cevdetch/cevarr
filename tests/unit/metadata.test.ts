import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createSettingsService } from "../../src/core/settings";
import { createTmdbClient } from "../../src/core/metadata/tmdb";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function makeLogger(): {
  readonly lines: string[];
  readonly logger: {
    readonly debug: (message: string) => void;
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
    readonly error: (message: string) => void;
  };
} {
  const lines: string[] = [];
  const logger = {
    debug: (message: string): void => {
      lines.push(message);
    },
    info: (message: string): void => {
      lines.push(message);
    },
    warn: (message: string): void => {
      lines.push(message);
    },
    error: (message: string): void => {
      lines.push(message);
    },
  };
  return { lines, logger };
}

function freshClient(response: Response): {
  client: ReturnType<typeof createTmdbClient>;
  requests: string[];
  logLines: string[];
} {
  const { db } = createTestDatabase("cevarr-tmdb-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "en-US" },
    { key: "metadata.tmdbApiKey", default: "test-key", secret: true },
  ]);
  const { lines: logLines, logger } = makeLogger();
  const requests: string[] = [];
  const client = createTmdbClient({
    db,
    settings,
    logger,
    fetch: ((input: Request | URL | string): Response => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      return response;
    }) as unknown as typeof globalThis.fetch,
  });
  return { client, requests, logLines };
}

describe("TMDB client", () => {
  test("maps search movies results", async () => {
    const { client, requests } = freshClient(
      new Response(
        JSON.stringify({
          results: [
            {
              id: 278,
              title: "The Matrix",
              release_date: "1999-03-31",
              overview: "A computer hacker learns...",
              poster_path: "/f89U3ADr1oqb1dP7tQ7h5z4xg8Q.jpg",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const results = await client.searchMovies("The Matrix");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      id: "278",
      title: "The Matrix",
      year: 1999,
      overview: "A computer hacker learns...",
      posterPath: "/f89U3ADr1oqb1dP7tQ7h5z4xg8Q.jpg",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/search/movie");
    expect(requests[0]).toContain("query=The+Matrix");
    expect(requests[0]).toContain("language=en-US");
  });

  test("maps search series results", async () => {
    const { client } = freshClient(
      new Response(
        JSON.stringify({
          results: [
            {
              id: 1399,
              name: "Game of Thrones",
              first_air_date: "2011-04-17",
              overview: "Seven noble families fight...",
              poster_path: "/u3bZgnGQ9T01sWNadqOzl2y68.jpg",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const results = await client.searchSeries("Game of Thrones");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      id: "1399",
      name: "Game of Thrones",
      firstAirDate: "2011-04-17",
      overview: "Seven noble families fight...",
      posterPath: "/u3bZgnGQ9T01sWNadqOzl2y68.jpg",
    });
  });

  test("maps movie details including studio", async () => {
    const { client } = freshClient(
      new Response(
        JSON.stringify({
          id: 278,
          title: "The Matrix",
          release_date: "1999-03-31",
          overview: "A computer hacker learns...",
          poster_path: "/poster.jpg",
          runtime: 136,
          credits: {
            production_companies: [{ name: "Warner Bros." }],
          },
        }),
        { status: 200 },
      ),
    );
    const movie = await client.getMovie("278");
    expect(movie).toEqual({
      id: "278",
      title: "The Matrix",
      year: 1999,
      overview: "A computer hacker learns...",
      posterPath: "/poster.jpg",
      runtime: 136,
      releaseDate: "1999-03-31",
      studio: "Warner Bros.",
      certification: "",
    });
  });

  test("maps series details with seasons", async () => {
    const { client } = freshClient(
      new Response(
        JSON.stringify({
          id: 1399,
          name: "Game of Thrones",
          first_air_date: "2011-04-17",
          overview: "Seven noble families fight...",
          poster_path: "/poster.jpg",
          seasons: [
            {
              season_number: 1,
              name: "Season 1",
              overview: "The first season",
              poster_path: "/s1.jpg",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const series = await client.getSeries("1399");
    expect(series.id).toBe("1399");
    const [firstSeason] = series.seasons;
    expect(firstSeason).toBeDefined();
    if (firstSeason !== undefined) {
      expect(firstSeason.seasonNumber).toBe(1);
      expect(firstSeason.title).toBe("Season 1");
    }
  });

  test("maps season episodes", async () => {
    const { client, requests } = freshClient(
      new Response(
        JSON.stringify({
          id: 1399,
          name: "Game of Thrones",
          season_number: 1,
          episodes: [
            {
              episode_number: 1,
              name: "Winter Is Coming",
              air_date: "2011-04-17",
              overview: "Eddard Stark is forced to accept...",
              still_path: "/s1e1.jpg",
            },
            {
              episode_number: 2,
              name: "The Kingsroad",
              air_date: "2011-04-24",
              overview: "The Starks take a trip...",
              still_path: null,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const episodes = await client.getSeasonEpisodes("1399", 1);
    expect(episodes).toEqual([
      {
        seasonNumber: 1,
        episodeNumber: 1,
        absoluteNumber: null,
        title: "Winter Is Coming",
        airDate: "2011-04-17",
        overview: "Eddard Stark is forced to accept...",
        stillPath: "/s1e1.jpg",
      },
      {
        seasonNumber: 1,
        episodeNumber: 2,
        absoluteNumber: null,
        title: "The Kingsroad",
        airDate: "2011-04-24",
        overview: "The Starks take a trip...",
        stillPath: "",
      },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/tv/1399/season/1");
  });

  test("maps external ids thetvdb id", async () => {
    const { client, requests } = freshClient(
      new Response(JSON.stringify({ id: 1399, thetvdb_id: 121_361, imdb_id: "tt0944947" }), {
        status: 200,
      }),
    );
    expect(await client.getSeriesExternalIds("1399")).toEqual({
      tvdbId: 121_361,
      imdbId: "tt0944947",
    });
    expect(requests[0]).toContain("/tv/1399/external_ids");
  });

  test("external ids maps a missing thetvdb id to null", async () => {
    const { client } = freshClient(
      new Response(JSON.stringify({ id: 1399, thetvdb_id: null }), { status: 200 }),
    );
    expect(await client.getSeriesExternalIds("1399")).toEqual({ tvdbId: null, imdbId: null });
  });

  test("maps the external ids of a movie", async () => {
    const { client, requests } = freshClient(
      new Response(JSON.stringify({ id: 329_865, imdb_id: "tt2543164" }), { status: 200 }),
    );
    expect(await client.getMovieExternalIds("329865")).toEqual({ imdbId: "tt2543164" });
    expect(requests[0]).toContain("/movie/329865/external_ids");
  });

  test("findById maps a TVDB movie result", async () => {
    const { client } = freshClient(
      new Response(
        JSON.stringify({
          movie_results: [
            {
              id: 278,
              title: "The Matrix",
              release_date: "1999-03-31",
              poster_path: "/poster.jpg",
            },
          ],
          tv_results: [],
        }),
        { status: 200 },
      ),
    );
    const result = await client.findById("tvdb", "12345");
    expect(result).toEqual({
      id: "278",
      title: "The Matrix",
      year: 1999,
      type: "movie",
      posterPath: "/poster.jpg",
    });
  });

  test("findById throws when nothing matches", async () => {
    const { client } = freshClient(
      new Response(JSON.stringify({ movie_results: [], tv_results: [] }), {
        status: 200,
      }),
    );
    let thrown: unknown = null;
    try {
      await client.findById("tvdb", "000");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).not.toBeNull();
    expect(String(thrown)).toMatch(/No TMDB match/u);
  });

  test("invalid key throws a typed error", async () => {
    const { db } = createTestDatabase("cevarr-tmdb-invalid-");
    databases.push(db);
    runMigrations(db, loadCoreMigrations());
    const settings = createSettingsService(db, [
      { key: "app.name", default: "Cevarr" },
      { key: "general.timezone", default: "en-US" },
      { key: "metadata.tmdbApiKey", default: "bad-key", secret: true },
    ]);
    const { logger } = makeLogger();
    const client = createTmdbClient({
      db,
      settings,
      logger,
      fetch: ((_input: Request | URL | string): Response =>
        new Response(JSON.stringify({ status_message: "Invalid API key" }), {
          status: 401,
        })) as unknown as typeof globalThis.fetch,
    });
    let thrown: unknown = null;
    try {
      await client.searchMovies("x");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).not.toBeNull();
    expect(String(thrown)).toMatch(/invalid or missing/iu);
  });
});
