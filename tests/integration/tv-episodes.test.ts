/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { createTvService } from "../../src/modules/tv/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import type { TvdbClient } from "../../src/core/metadata/tvdb";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Fake TMDB: series detail with two seasons, episodes per season, no external ids. */
const fakeFetch = (async (input: Request | URL | string): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const json = jsonResponse;
  if (url.includes("/tv/1399/season/0")) {
    return json({
      episodes: [
        {
          episode_number: 1,
          name: "Inside Game of Thrones",
          air_date: "2011-04-10",
          overview: "Behind the scenes",
          still_path: "/s0e1.jpg",
        },
      ],
    });
  }
  if (url.includes("/tv/1399/season/2")) {
    return json({
      episodes: [
        {
          episode_number: 1,
          name: "Two Dragons",
          air_date: "2018-01-07",
          overview: "S2 premiere",
          still_path: "/s2e1.jpg",
        },
      ],
    });
  }
  if (url.includes("/tv/1399/season/1")) {
    return json({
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
    });
  }
  if (url.includes("/tv/1399/external_ids")) {
    return json({ id: 1399, thetvdb_id: 81_189 });
  }
  if (url.includes("/tv/1399")) {
    return json({
      id: 1399,
      name: "Game of Thrones",
      first_air_date: "2011-04-17",
      overview: "Seven noble families fight...",
      poster_path: "/poster.jpg",
      seasons: [
        { season_number: 0, name: "Specials", overview: "", poster_path: null },
        { season_number: 1, name: "Season 1", overview: "First", poster_path: "/s1.jpg" },
        { season_number: 2, name: "Season 2", overview: "Second", poster_path: "/s2.jpg" },
      ],
    });
  }
  return new Response("not found", { status: 404 });
}) as unknown as typeof globalThis.fetch;

/** Fake TVDB: S1E1 splits into two TVDB episodes, shifting later numbers by one. */
const fakeTvdb: TvdbClient = {
  configured: true,
  getSeriesEpisodes: async (tvdbSeriesId) => {
    if (tvdbSeriesId !== 81_189) {
      return [];
    }
    return [
      {
        id: 201,
        seasonNumber: 1,
        episodeNumber: 1,
        absoluteNumber: 1,
        title: "Part One",
        airDate: "2011-04-17",
      },
      {
        id: 202,
        seasonNumber: 1,
        episodeNumber: 2,
        absoluteNumber: 2,
        title: "Part Two",
        airDate: "2011-04-17",
      },
      {
        id: 203,
        seasonNumber: 1,
        episodeNumber: 3,
        absoluteNumber: 3,
        title: "The Kingsroad",
        airDate: "2011-04-24",
      },
      {
        id: 204,
        seasonNumber: 2,
        episodeNumber: 1,
        absoluteNumber: 4,
        title: "Two Dragons",
        airDate: "2018-01-07",
      },
    ];
  },
};

function boot(options: { readonly tvdb?: TvdbClient; readonly downloadsService?: never } = {}): {
  db: Database;
  library: ReturnType<typeof createLibraryRepository>;
  service: ReturnType<typeof createTvService>;
  settings: ReturnType<typeof createSettingsService>;
  metadata: ReturnType<typeof createTmdbClient>;
  downloads: ReturnType<typeof createDownloadRepository>;
  releases: ReturnType<typeof createReleasesRepository>;
} {
  const database = createTestDatabase("cevarr-tv-episodes-");
  databases.push(database);
  runMigrations(database.db, loadCoreMigrations());
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "fake-key", secret: true },
    { key: "downloads.defaultClient", default: "1" },
  ]);
  const library = createLibraryRepository(database.db);
  const releases = createReleasesRepository(database.db);
  const downloads = createDownloadRepository(database.db);
  const logger = quietLogger();
  const metadata = createTmdbClient({
    db: database.db,
    settings,
    logger,
    fetch: fakeFetch,
  });
  const downloadsService = createDownloadService({
    db: database.db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const service = createTvService({
    db: database.db,
    grabDecision: testGrabDecision(database.db),
    logger,
    library,
    releases,
    downloads,
    downloadsService,
    metadata,
    indexers: createIndexerRegistry(database.db, logger, settings),
    importPipeline: createImportPipeline({
      db: database.db,
      downloads,
      library,
      settings,
    }),
    tvdb: options.tvdb,
    settings,
  });
  return { db: database.db, library, service, settings, metadata, downloads, releases };
}

type Library = ReturnType<typeof createLibraryRepository>;

function addThrones(library: Library): number {
  return library.upsertItem({
    module: "tv",
    type: "series",
    title: "Game of Thrones",
    sortTitle: "Game of Thrones",
    year: 2011,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1399",
    monitor: true,
    rootFolderId: null,
    folderPath: "/data/media/tv/1399",
  }).id;
}

function absoluteByTitle(library: Library, itemId: number): Record<string, number | null> {
  return Object.fromEntries(
    library.findEpisodesBySeries(itemId).map((episode) => [episode.title, episode.absoluteNumber]),
  );
}

describe("tv episodes from TMDB", () => {
  test("refreshSeriesMetadata populates episodes, storing specials unmonitored", async () => {
    const { library, service } = boot();
    const itemId = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/1399",
    }).id;

    await service.refreshSeriesMetadata(itemId);

    const seasons = library.findSeasonsBySeries(itemId);
    expect(seasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);

    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes).toHaveLength(4);
    const special = episodes.find((episode) => episode.title === "Inside Game of Thrones");
    expect(special).toMatchObject({ episodeNumber: 1, monitored: false, absoluteNumber: null });
    const s1e1 = episodes.find((episode) => episode.episodeNumber === 1 && episode.airDate === "2011-04-17");
    expect(s1e1?.title).toBe("Winter Is Coming");
    expect(s1e1?.stillPath).toBe("/s1e1.jpg");
    const s2e1 = episodes.find((episode) => episode.title === "Two Dragons");
    expect(s2e1).toBeDefined();
  });

  test("refreshSeriesMetadata stores the TVDB mapping on episodes", async () => {
    const { library, service } = boot({ tvdb: fakeTvdb });
    const itemId = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/1399",
    }).id;

    await service.refreshSeriesMetadata(itemId);

    const episodes = library.findEpisodesBySeries(itemId);
    const byTitle = new Map(episodes.map((episode) => [episode.title, episode]));
    // TMDB S1E1 (2011-04-17) matched TVDB S1E1; TMDB S1E2 (2011-04-24) -> TVDB S1E3.
    expect(byTitle.get("Winter Is Coming")?.tvdbEpisodeId).toBe(201);
    expect(byTitle.get("Winter Is Coming")?.tvdbEpisodeNumber).toBe(1);
    expect(byTitle.get("The Kingsroad")?.tvdbEpisodeId).toBe(203);
    expect(byTitle.get("The Kingsroad")?.tvdbEpisodeNumber).toBe(3);
    expect(byTitle.get("Two Dragons")?.tvdbEpisodeId).toBe(204);
  });

  test("a refresh fills in the absolute numbers of a stored series", async () => {
    const counted = boot();
    const itemId = addThrones(counted.library);
    await counted.service.refreshSeriesMetadata(itemId);
    expect(absoluteByTitle(counted.library, itemId)).toEqual({
      "Inside Game of Thrones": null,
      "Winter Is Coming": 1,
      "The Kingsroad": 2,
      "Two Dragons": 3,
    });
  });

  test("TheTVDB's absolute numbers win, and stay while it does not answer", async () => {
    let answers = true;
    const { library, service } = boot({
      tvdb: {
        configured: true,
        getSeriesEpisodes: async (id) => (answers ? fakeTvdb.getSeriesEpisodes(id) : []),
      },
    });
    const itemId = addThrones(library);
    const fromTvdb = { "Inside Game of Thrones": null, "Winter Is Coming": 1, "The Kingsroad": 3, "Two Dragons": 4 };

    await service.refreshSeriesMetadata(itemId);
    expect(absoluteByTitle(library, itemId)).toEqual(fromTvdb);

    answers = false;
    await service.refreshSeriesMetadata(itemId);
    expect(absoluteByTitle(library, itemId)).toEqual(fromTvdb);
  });

  test("manual grab translates the release to the mapped episode", async () => {
    const { db, library, service, settings, metadata, downloads, releases } = boot({
      tvdb: fakeTvdb,
    });
    const itemId = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/1399",
    }).id;
    await service.refreshSeriesMetadata(itemId);
    const kingsroad = library.findEpisodesBySeries(itemId).find((episode) => episode.title === "The Kingsroad");
    expect(kingsroad).toBeDefined();

    // Swap the downloads service for a recorder via a fresh service instance.
    const grabs: { itemId: number; episodeId?: number | null }[] = [];
    const log = quietLogger();
    const recorder = createTvService({
      db,
      grabDecision: testGrabDecision(db),
      logger: log,
      library,
      releases,
      downloads,
      downloadsService: {
        grab: async (options: { readonly itemId: number; readonly episodeId?: number | null }): Promise<void> => {
          grabs.push({ itemId: options.itemId, episodeId: options.episodeId ?? null });
        },
      } as never,
      metadata,
      indexers: createIndexerRegistry(db, quietLogger(), settings),
      importPipeline: createImportPipeline({
        db,
        downloads,
        library,
        settings,
      }),
      settings,
    });
    // TVDB S1E3 is TMDB S1E2 ("The Kingsroad").
    await recorder.grabSeries({
      itemId,
      releaseTitle: "Game.of.Thrones.S01E03.1080p.WEB-DL",
      link: "magnet:?xt=urn:btih:abc",
    });
    expect(grabs).toHaveLength(1);
    expect(grabs[0]?.episodeId).toBe(kingsroad?.id);
  });

  test("without a TVDB client, refresh leaves coordinates null", async () => {
    const { library, service } = boot();
    const itemId = library.upsertItem({
      module: "tv",
      type: "series",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "1399",
      monitor: true,
      rootFolderId: null,
      folderPath: "/data/media/tv/1399",
    }).id;

    await service.refreshSeriesMetadata(itemId);

    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes.length).toBeGreaterThan(0);
    expect(episodes.every((episode) => episode.tvdbEpisodeId === null)).toBe(true);
  });

  test("addSeries with episodes stores them", () => {
    const { library, service } = boot();
    const itemId = service.addSeries({
      providerId: "1399",
      title: "Game of Thrones",
      sortTitle: "Game of Thrones",
      year: 2011,
      overview: "Seven noble families fight...",
      posterPath: "/poster.jpg",
      monitor: true,
      rootFolderId: null,
      qualityProfileId: null,
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "First",
          posterPath: "/s1.jpg",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              absoluteNumber: null,
              title: "Winter Is Coming",
              airDate: "2011-04-17",
              overview: "Eddard Stark is forced to accept...",
              stillPath: "/s1e1.jpg",
              monitored: true,
            },
          ],
        },
      ],
    });
    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]?.title).toBe("Winter Is Coming");
  });
});
