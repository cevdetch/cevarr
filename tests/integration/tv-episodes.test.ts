/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { createLogger, type Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { createTvService } from "../../src/modules/tv/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";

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
    return json({ id: 1399, thetvdb_id: null });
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

function boot(): {
  db: Database;
  library: ReturnType<typeof createLibraryRepository>;
  service: ReturnType<typeof createTvService>;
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
    settings,
  });
  return { db: database.db, library, service };
}

describe("tv episodes from TMDB", () => {
  test("refreshSeriesMetadata populates episodes, skipping specials", async () => {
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
      status: "wanted",
    }).id;

    await service.refreshSeriesMetadata(itemId);

    const seasons = library.findSeasonsBySeries(itemId);
    expect(seasons.map((season) => season.seasonNumber)).toEqual([1, 2]);

    const episodes = library.findEpisodesBySeries(itemId);
    expect(episodes).toHaveLength(3);
    const s1e1 = episodes.find(
      (episode) => episode.episodeNumber === 1 && episode.airDate === "2011-04-17",
    );
    expect(s1e1?.title).toBe("Winter Is Coming");
    expect(s1e1?.stillPath).toBe("/s1e1.jpg");
    const s2e1 = episodes.find((episode) => episode.title === "Two Dragons");
    expect(s2e1).toBeDefined();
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
