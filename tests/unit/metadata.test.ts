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
    { key: "general.timezone", default: "Europe/Berlin" },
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

/** A client with this language chosen; pages are keyed by path and language. */
function translatedClient(
  language: string,
  pages: Record<string, unknown>,
): { client: ReturnType<typeof createTmdbClient>; db: Database; requests: string[] } {
  const { db } = createTestDatabase("cevarr-tmdb-language-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "metadata.language", default: language },
    { key: "metadata.tmdbApiKey", default: "test-key", secret: true },
  ]);
  const requests: string[] = [];
  const client = createTmdbClient({
    db,
    settings,
    logger: makeLogger().logger,
    fetch: ((input: string): Response => {
      const url = new URL(input);
      const page = `${url.pathname.replace("/3", "")} ${url.searchParams.get("language") ?? ""}`;
      requests.push(page);
      return Response.json(pages[page] ?? {});
    }) as unknown as typeof globalThis.fetch,
  });
  return { client, db, requests };
}

describe("metadata language", () => {
  test("a movie keeps its English title and takes the translated texts", async () => {
    const { client } = translatedClient("de-DE", {
      "/movie/1 en-US": { id: 1, title: "Spirited Away", overview: "A girl", poster_path: "/en" },
      "/movie/1 de-DE": {
        id: 1,
        title: "Chihiros Reise ins Zauberland",
        overview: "Über Chihiro",
        poster_path: "/de",
      },
    });
    expect(await client.getMovie("1")).toMatchObject({
      title: "Spirited Away",
      overview: "Über Chihiro",
      posterPath: "/de",
    });
  });

  test("a missing translation falls back to English", async () => {
    const { client } = translatedClient("de-DE", {
      "/movie/1 en-US": { id: 1, title: "Film", overview: "English", poster_path: "/en" },
      "/movie/1 de-DE": { id: 1, title: "Film", overview: "", poster_path: null },
    });
    expect(await client.getMovie("1")).toMatchObject({ overview: "English", posterPath: "/en" });
  });

  test("seasons are translated, the series title is not", async () => {
    const { client } = translatedClient("de-DE", {
      "/tv/1 en-US": {
        id: 1,
        name: "Money Heist",
        overview: "A heist",
        seasons: [{ season_number: 1, name: "Season 1", overview: "First" }],
      },
      "/tv/1 de-DE": {
        id: 1,
        name: "Haus des Geldes",
        overview: "Großer Raub",
        seasons: [{ season_number: 1, name: "Staffel 1", overview: "" }],
      },
    });
    const series = await client.getSeries("1");
    expect(series).toMatchObject({ name: "Money Heist", overview: "Großer Raub" });
    expect(series.seasons[0]).toMatchObject({ title: "Staffel 1", overview: "First" });
  });

  test("an episode TMDB only numbers keeps its English title", async () => {
    const { client } = translatedClient("fr-FR", {
      "/tv/1/season/1 en-US": {
        episodes: [
          { episode_number: 1, name: "Pilot", overview: "One" },
          { episode_number: 2, name: "Second", overview: "Two" },
        ],
      },
      "/tv/1/season/1 fr-FR": {
        episodes: [
          { episode_number: 1, name: "Le pilote", overview: "Un" },
          { episode_number: 2, name: "Épisode 2", overview: "" },
        ],
      },
    });
    const episodes = await client.getSeasonEpisodes("1", 1);
    expect(episodes.map(({ title, overview }) => [title, overview])).toEqual([
      ["Le pilote", "Un"],
      ["Second", "Two"],
    ]);
  });

  test("another language is not answered from the cache of the first", async () => {
    const { client, db, requests } = translatedClient("de-DE", {
      "/movie/1 en-US": { id: 1, title: "Film", overview: "English" },
      "/movie/1 de-DE": { id: 1, title: "Film", overview: "Deutsch" },
      "/movie/1 fr-FR": { id: 1, title: "Film", overview: "Français" },
    });
    await client.getMovie("1");
    db.query("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(
      "metadata.language",
      "fr-FR",
      new Date().toISOString(),
    );
    expect(await client.getMovie("1")).toMatchObject({ overview: "Français" });
    expect(requests.toSorted()).toEqual(["/movie/1 de-DE", "/movie/1 en-US", "/movie/1 fr-FR"]);
  });

  test("searches stay English", async () => {
    const { client, requests } = translatedClient("de-DE", {});
    await client.searchMovies("Film");
    expect(requests).toEqual(["/search/movie en-US"]);
  });
});

describe("original language and titles", () => {
  test("come from the translations, without regions and without repeats", async () => {
    const { client, requests } = freshClient(
      Response.json({
        id: 1,
        title: "Spirited Away",
        original_title: "千と千尋の神隠し",
        original_language: "ja",
        translations: {
          translations: [
            { iso_639_1: "en", iso_3166_1: "US", data: { title: "Spirited Away" } },
            { iso_639_1: "pt", iso_3166_1: "PT", data: { title: "A Viagem de Chihiro" } },
            { iso_639_1: "pt", iso_3166_1: "BR", data: { title: "A Viagem de Chihiro" } },
            { iso_639_1: "da", iso_3166_1: "DK", data: { title: "" } },
          ],
        },
      }),
    );
    const { originalLanguage, titles } = await client.getMovie("1");
    expect(requests[0]).toContain("translations");
    expect(originalLanguage).toBe("ja");
    expect(titles).toEqual([
      { language: "ja", title: "千と千尋の神隠し" },
      { language: "en", title: "Spirited Away" },
      { language: "pt", title: "A Viagem de Chihiro" },
    ]);
  });

  test("the original title in Latin letters comes before the one in its own script", async () => {
    const alternatives = [
      { iso_3166_1: "TH", title: "Khamsap", type: "romanization" },
      { iso_3166_1: "JP", title: "Frieren Mini Anime", type: "special" },
      { iso_3166_1: "JP", title: "Sousou no Frieren", type: "Romaji" },
      { iso_3166_1: "JP", title: "Sōsō no Furīren", type: "Hepburn Romanization" },
    ];
    const page = { id: 1, origin_country: ["JP"], original_language: "ja" };
    const series = freshClient(
      Response.json({
        ...page,
        name: "Frieren",
        original_name: "葬送のフリーレン",
        alternative_titles: { results: alternatives },
      }),
    );
    const film = freshClient(
      Response.json({
        ...page,
        title: "Frieren",
        original_title: "葬送のフリーレン",
        alternative_titles: { titles: alternatives },
      }),
    );
    const expected = [
      { language: "ja", title: "Sousou no Frieren" },
      { language: "ja", title: "葬送のフリーレン" },
      { language: "en", title: "Frieren" },
    ];

    expect(await series.client.getSeries("1")).toMatchObject({ titles: expected });
    expect(await film.client.getMovie("1")).toMatchObject({ titles: expected });
    expect([...series.requests, ...film.requests].every((url) => url.includes("alternative_titles"))).toBe(true);
  });

  test.each([
    ["cn", "zh"],
    ["xx", null],
    ["", null],
  ])("a series in %p is in %p", async (language, expected) => {
    const page = { id: 1, name: "Series", original_name: "Series", original_language: language };
    const { client } = freshClient(Response.json(page));
    const { originalLanguage } = await client.getSeries("1");
    expect(originalLanguage).toBe(expected);
  });
});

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
      originalLanguage: null,
      titles: [{ language: "en", title: "The Matrix" }],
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
              runtime: 62,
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
        title: "Winter Is Coming",
        airDate: "2011-04-17",
        runtime: 62,
        overview: "Eddard Stark is forced to accept...",
        stillPath: "/s1e1.jpg",
      },
      {
        seasonNumber: 1,
        episodeNumber: 2,
        title: "The Kingsroad",
        airDate: "2011-04-24",
        runtime: null,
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
    const { client } = freshClient(new Response(JSON.stringify({ id: 1399, thetvdb_id: null }), { status: 200 }));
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

describe("the state of the TMDB key", () => {
  test("follows the last answer, and ends with the key", async () => {
    const { db } = createTestDatabase("cevarr-tmdb-key-");
    databases.push(db);
    runMigrations(db, loadCoreMigrations());
    const settings = createSettingsService(db, [
      { key: "metadata.language", default: "en-US" },
      { key: "metadata.tmdbApiKey", default: "first-key", secret: true },
    ]);
    let status = 200;
    const client = createTmdbClient({
      db,
      settings,
      logger: makeLogger().logger,
      fetch: ((): Response => Response.json({ results: [] }, { status })) as unknown as typeof globalThis.fetch,
    });
    expect(client.keyState?.()).toBeNull();

    await client.searchMovies("one");
    expect(client.keyState?.()).toBe("accepted");

    status = 401;
    expect(await client.searchMovies("two").catch(String)).toContain("invalid");
    expect(client.keyState?.()).toBe("refused");

    // An outage says nothing of the key.
    status = 500;
    expect(await client.searchMovies("three").catch(String)).toContain("500");
    expect(client.keyState?.()).toBe("refused");

    settings.set("metadata.tmdbApiKey", "second-key");
    expect(client.keyState?.()).toBeNull();
  });
});
