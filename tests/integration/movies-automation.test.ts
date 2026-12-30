/* eslint-disable import/max-dependencies -- the test wires the services under test */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { DownloadService, IndexerRegistry, MetadataProvider } from "../../src/core";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { JobHandlerDeps, ModuleContext } from "../../src/core/modules";
import { moviesModule } from "../../src/modules/movies/manifest";
import { createMovieService } from "../../src/modules/movies/service";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const logger = createLogger({ level: "error", sink: discardLogLine });

interface GrabCall {
  readonly itemId: number;
  readonly releaseTitle: string;
  readonly link: string;
  readonly indexerId?: number | null;
  readonly episodeId?: number | null;
  readonly automatic?: boolean;
  readonly versionId?: number | null;
}

interface Harness {
  readonly db: Database;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly releases: ReturnType<typeof createReleasesRepository>;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly seenReleases: ReturnType<typeof createSeenReleases>;
  readonly itemId: number;
  readonly indexerId: number;
  readonly grabs: GrabCall[];
  readonly downloadsService: DownloadService;
}

function boot(): Harness {
  const { db } = createTestDatabase("cevarr-movies-automation-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const indexer = createIndexerRegistry(db, logger, settings).add({
    name: "Fake",
    url: "http://indexer.test",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "movies",
    rateLimitMs: 0,
  });
  const grabs: GrabCall[] = [];
  const downloadsService = {
    grab: async (options: GrabCall): Promise<void> => {
      grabs.push(options);
    },
  } as unknown as DownloadService;

  const item = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "The Matrix",
    sortTitle: "The Matrix",
    year: 1999,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "603",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });

  return {
    db,
    library,
    releases,
    settings,
    seenReleases: createSeenReleases(db),
    itemId: item.id,
    indexerId: indexer.id,
    grabs,
    downloadsService,
  };
}

const release = {
  title: "The.Matrix.1999.1080p.BluRay.x264-GROUP",
  size: 1_500_000_000,
  seeders: 20,
  leechers: 1,
  infohash: null,
  guid: null,
  indexer: "Fake",
  category: null,
  publishDate: "1999-03-31",
  link: "magnet:?xt=urn:btih:5555555555555555555555555555555555555555",
};

/** Nothing is searched for without an enabled download client. */
function addClient(harness: Harness): void {
  createDownloadRepository(harness.db).createDownloadClient({
    name: "Client",
    baseUrl: "http://client.test",
    username: "u",
    password: "p",
    type: "qbittorrent",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
}

function movieService(harness: Harness, results: readonly (typeof release)[]): ReturnType<typeof createMovieService> {
  const indexers = {
    enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
    search: async () => results,
  } as unknown as IndexerRegistry;
  addClient(harness);
  return createMovieService({
    db: harness.db,
    grabDecision: testGrabDecision(harness.db, indexers),
    logger,
    library: harness.library,
    releases: harness.releases,
    downloads: createDownloadRepository(harness.db),
    downloadsService: harness.downloadsService,
    metadata: {} as MetadataProvider,
    indexers,
    importPipeline: {} as never,
    settings: harness.settings,
    seenReleases: harness.seenReleases,
  });
}

function strictProfile(harness: Harness): void {
  const profile = harness.releases.createQualityProfile({
    name: "2160p only",
    mediaType: "movies",
    qualities: [
      { resolution: "2160p", source: "BluRay" },
      { resolution: "1080p", source: "BluRay" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages: [],
    cutoff: 0,
  });
  harness.releases.setItemQualityProfile(harness.itemId, profile.id);
}

describe("movie auto-search delay profile", () => {
  test("waits for a below-cutoff release inside the delay window", async () => {
    const harness = boot();
    strictProfile(harness);
    harness.settings.set("downloads.delayMinutes", "30");
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    const service = movieService(harness, [belowCutoff]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toMatch(/waiting 30 min/iu);
    expect(harness.grabs.length).toBe(0);
    // The release is now marked seen, so the delay clock is running.
    expect(harness.seenReleases.firstSeenAt(harness.indexerId, belowCutoff.title)).not.toBeNull();
  });

  test("grabs a below-cutoff release once it has aged past the delay", async () => {
    const harness = boot();
    strictProfile(harness);
    harness.settings.set("downloads.delayMinutes", "30");
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    harness.seenReleases.mark(harness.indexerId, belowCutoff.title);
    harness.db
      .prepare("UPDATE seen_releases SET first_seen_at = ? WHERE guid = ?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), belowCutoff.title);
    const service = movieService(harness, [belowCutoff]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(true);
    expect(result.releaseTitle).toBe(belowCutoff.title);
  });

  test("a per-quality delay applies without the global setting", async () => {
    const harness = boot();
    const profile = harness.releases.createQualityProfile({
      name: "2160p only, delayed 1080p",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30],
    });
    harness.releases.setItemQualityProfile(harness.itemId, profile.id);
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    const service = movieService(harness, [belowCutoff]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toMatch(/waiting 30 min/iu);
    expect(harness.grabs.length).toBe(0);
  });

  test("a per-quality delay overrides a shorter global wait", async () => {
    const harness = boot();
    const profile = harness.releases.createQualityProfile({
      name: "2160p only, delayed 1080p",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 60],
    });
    harness.releases.setItemQualityProfile(harness.itemId, profile.id);
    harness.settings.set("downloads.delayMinutes", "30");
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    // Aged past the global 30 but not the per-rung 60: still held.
    harness.seenReleases.mark(harness.indexerId, belowCutoff.title);
    harness.db
      .prepare("UPDATE seen_releases SET first_seen_at = ? WHERE guid = ?")
      .run(new Date(Date.now() - 45 * 60_000).toISOString(), belowCutoff.title);
    const service = movieService(harness, [belowCutoff]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toMatch(/waiting 60 min/iu);
    expect(harness.grabs.length).toBe(0);
  });

  test("delay off grabs a below-cutoff release at once when there is no file", async () => {
    const harness = boot();
    strictProfile(harness);
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    const service = movieService(harness, [belowCutoff]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(true);
    expect(harness.grabs.length).toBe(1);
  });
});

describe("movie auto-search", () => {
  test("grabs the best accepted release with its indexer id", async () => {
    const harness = boot();
    const service = movieService(harness, [release]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(true);
    expect(result.releaseTitle).toBe(release.title);
    expect(harness.grabs).toEqual([
      {
        itemId: harness.itemId,
        releaseTitle: release.title,
        link: release.link,
        indexerId: harness.indexerId,
        versionId: null,
        automatic: true,
      },
    ]);
  });

  test("returns a reason when the profile rejects every release", async () => {
    const harness = boot();
    const service = movieService(harness, [{ ...release, title: "The.Matrix.1999.480p.DVDRip.x264-GROUP" }]);

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toMatch(/quality profile/iu);
    expect(harness.grabs.length).toBe(0);
  });

  test("returns a reason when the indexers fail", async () => {
    const harness = boot();
    const indexers = {
      enabled: () => [],
      search: async (): Promise<never> => {
        throw new Error("indexer down");
      },
    } as unknown as IndexerRegistry;
    addClient(harness);
    const service = createMovieService({
      db: harness.db,
      grabDecision: testGrabDecision(harness.db, indexers),
      logger,
      library: harness.library,
      releases: harness.releases,
      downloads: createDownloadRepository(harness.db),
      downloadsService: harness.downloadsService,
      metadata: {} as MetadataProvider,
      indexers,
      importPipeline: {} as never,
      settings: harness.settings,
      seenReleases: harness.seenReleases,
    });

    const result = await service.autoSearchMovie(harness.itemId);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toBe("Search failed.");
  });
});

function jobContext(harness: Harness): JobHandlerDeps {
  const adapter = {
    supports: (mediaType: string): boolean => mediaType === "movies",
    rssFeed: async (): Promise<(typeof release)[]> => [release],
  };
  const indexers = {
    enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
    adapterFor: (): typeof adapter => adapter,
    search: async () => [release],
  } as unknown as IndexerRegistry;

  return {
    db: harness.db,
    grabDecision: testGrabDecision(harness.db, indexers),
    indexers,
    releases: harness.releases,
    downloadsService: harness.downloadsService,
    library: harness.library,
    seenReleases: createSeenReleases(harness.db),
    logger,
    metadata: {} as MetadataProvider,
    settings: harness.settings,
  };
}

describe("movie jobs", () => {
  test("RSS sync grabs a matching movie once", async () => {
    const harness = boot();
    const downloads = createDownloadRepository(harness.db);
    const clientRow = downloads.createDownloadClient({
      name: "Client",
      baseUrl: "http://client.test",
      username: "u",
      password: "p",
      type: "qbittorrent",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const context = {
      ...jobContext(harness),
      downloadsService: {
        grab: async (options: GrabCall): Promise<void> => {
          harness.grabs.push(options);
          downloads.createDownload({
            itemId: options.itemId,
            downloadClientId: clientRow.id,
            episodeId: null,
            indexerId: null,
            size: 0,
            releaseTitle: options.releaseTitle,
            clientId: "abc",
            category: "movies",
            status: "grabbed",
          });
        },
      } as unknown as DownloadService,
    };
    const handlers = createJobHandlers("movies");

    const first = await handlers.rssSync(context);
    expect(first.grabbed).toBe(1);
    expect(harness.grabs[0]?.itemId).toBe(harness.itemId);

    const second = await handlers.rssSync(context);
    expect(second.grabbed).toBe(0);
    expect(second.skippedSeen).toBe(1);
  });

  test("backlog search grabs a wanted movie", async () => {
    const harness = boot();
    const handlers = createJobHandlers("movies");

    const stats = await handlers.backlogSearch(jobContext(harness));

    expect(stats.itemsSearched).toBe(1);
    expect(stats.releasesFound).toBe(1);
    expect(stats.grabbed).toBe(1);
    expect(harness.grabs.length).toBe(1);
  });

  test("RSS sync grabs one release when a feed lists several for the movie", async () => {
    const harness = boot();
    const context = jobContext(harness);
    const other = { ...release, title: release.title.replace(/-[^-]+$/u, "-OTHER") };
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      adapterFor: () => ({
        supports: (): boolean => true,
        rssFeed: async (): Promise<(typeof release)[]> => [release, other],
      }),
    } as unknown as IndexerRegistry;

    const stats = await createJobHandlers("movies").rssSync({ ...context, indexers });

    expect(stats.grabbed).toBe(1);
    expect(harness.grabs.length).toBe(1);
  });

  test("backlog search grabs the best release, not the first one listed", async () => {
    const harness = boot();
    const better = { ...release, title: "The.Matrix.1999.2160p.BluRay.x265-BEST" };
    const worse = { ...release, title: "The.Matrix.1999.1080p.WEB-DL.x264-FIRST" };
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      search: async () => [worse, better],
    } as unknown as IndexerRegistry;

    await createJobHandlers("movies").backlogSearch({ ...jobContext(harness), indexers });

    expect(harness.grabs.map((grab) => grab.releaseTitle)).toEqual([better.title]);
  });

  test("metadata refresh updates the movie row", async () => {
    const harness = boot();
    const context = jobContext(harness);
    const metadata = {
      getMovie: async () => ({
        id: "603",
        title: "The Matrix",
        year: 1999,
        overview: "A hacker learns the truth.",
        posterPath: "/poster.jpg",
        runtime: 136,
        releaseDate: "1999-03-31",
        studio: "Warner Bros.",
        certification: "R",
      }),
    } as unknown as MetadataProvider;

    const refresh = moviesModule.jobs.find((job) => job.name === "movies.metadata-refresh");
    const stats = await refresh?.handler({ ...context, metadata } as unknown as ModuleContext);

    expect(stats?.itemsRefreshed).toBe(1);
    expect(harness.library.findItemById(harness.itemId)?.overview).toBe("A hacker learns the truth.");
  });

  test("RSS sync holds a below-cutoff release inside its delay, then grabs it aged", async () => {
    const harness = boot();
    const profile = harness.releases.createQualityProfile({
      name: "2160p only, delayed 1080p",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30],
    });
    harness.releases.setItemQualityProfile(harness.itemId, profile.id);
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    const context = jobContext(harness);
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      adapterFor: () => ({
        supports: (): boolean => true,
        rssFeed: async (): Promise<(typeof belowCutoff)[]> => [belowCutoff],
      }),
      search: async () => [belowCutoff],
    } as unknown as IndexerRegistry;
    const handlers = createJobHandlers("movies");

    const first = await handlers.rssSync({ ...context, indexers });
    expect(first.grabbed).toBe(0);
    expect(first.delayed).toBe(1);
    expect(harness.grabs.length).toBe(0);

    // Re-running while still young must not grab and must still count delayed.
    const second = await handlers.rssSync({ ...context, indexers });
    expect(second.grabbed).toBe(0);
    expect(second.delayed).toBe(1);

    // Aged past the 30 min rung delay, the held release grabs as a stopgap.
    harness.db
      .prepare("UPDATE seen_releases SET first_seen_at = ? WHERE guid = ?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), belowCutoff.title);
    const third = await handlers.rssSync({ ...context, indexers });
    expect(third.grabbed).toBe(1);
    expect(harness.grabs.length).toBe(1);
  });

  test("backlog search holds a below-cutoff movie release inside its delay", async () => {
    const harness = boot();
    const profile = harness.releases.createQualityProfile({
      name: "2160p only, delayed 1080p",
      mediaType: "movies",
      qualities: [
        { resolution: "2160p", source: "BluRay" },
        { resolution: "1080p", source: "BluRay" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30],
    });
    harness.releases.setItemQualityProfile(harness.itemId, profile.id);
    const belowCutoff = { ...release, title: "The.Matrix.1999.1080p.BluRay.x264-GROUP" };
    const context = jobContext(harness);
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      adapterFor: () => ({
        supports: (): boolean => true,
        rssFeed: async (): Promise<(typeof belowCutoff)[]> => [belowCutoff],
      }),
      search: async () => [belowCutoff],
    } as unknown as IndexerRegistry;
    const handlers = createJobHandlers("movies");

    const stats = await handlers.backlogSearch({ ...context, indexers });

    expect(stats.grabbed).toBe(0);
    expect(stats.delayed).toBe(1);
    expect(harness.grabs.length).toBe(0);
  });

  test("TV RSS sync holds a below-cutoff episode inside its delay, then grabs it aged", async () => {
    const harness = boot();
    const series = harness.library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Last of Us",
      sortTitle: "The Last of Us",
      year: 2023,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "100088",
      monitor: true,
      rootFolderId: null,
      folderPath: "",
    });
    harness.library.upsertSeries(series.id, {
      itemId: series.id,
      network: "",
      firstAirDate: "2023-01-15",
      status: "",
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              title: "Pilot",
              airDate: "2023-01-15",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
            },
          ],
        },
      ],
    });
    // TV profile: cutoff at 1080p WEB-DL; 720p WEB-DL is the delayed stopgap.
    const profile = harness.releases.createQualityProfile({
      name: "TV delayed",
      mediaType: "tv",
      qualities: [
        { resolution: "1080p", source: "WEB-DL" },
        { resolution: "720p", source: "WEB-DL" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 30],
    });
    harness.releases.setItemQualityProfile(series.id, profile.id);

    const belowCutoff = {
      ...release,
      title: "The.Last.of.Us.S01E01.720p.WEB-DL.x264-GROUP",
    };
    const context = jobContext(harness);
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      adapterFor: () => ({
        supports: (): boolean => true,
        rssFeed: async (): Promise<(typeof belowCutoff)[]> => [belowCutoff],
      }),
      search: async (): Promise<(typeof belowCutoff)[]> => [belowCutoff],
    } as unknown as IndexerRegistry;
    const handlers = createJobHandlers("tv");

    const first = await handlers.rssSync({ ...context, indexers });
    expect(first.grabbed).toBe(0);
    expect(first.delayed).toBe(1);
    expect(harness.grabs.length).toBe(0);

    harness.db
      .prepare("UPDATE seen_releases SET first_seen_at = ? WHERE guid = ?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), belowCutoff.title);
    const second = await handlers.rssSync({ ...context, indexers });
    expect(second.grabbed).toBe(1);
    expect(harness.grabs.length).toBe(1);
    expect(harness.grabs[0]?.itemId).toBe(series.id);
  });

  test("TV RSS grab translates TVDB numbers to the mapped episode", async () => {
    const harness = boot();
    const series = harness.library.upsertItem({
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
    });
    harness.library.upsertSeries(series.id, {
      itemId: series.id,
      network: "",
      firstAirDate: "2011-04-17",
      status: "",
      tvdbId: 81_189,
      seasons: [
        {
          seasonNumber: 1,
          title: "Season 1",
          overview: "",
          posterPath: "",
          monitored: true,
          episodes: [
            {
              episodeNumber: 1,
              title: "Winter Is Coming",
              airDate: "2011-04-17",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 1,
              tvdbEpisodeId: 201,
            },
            {
              episodeNumber: 2,
              title: "The Kingsroad",
              airDate: "2011-04-24",
              overview: "",
              stillPath: "",
              monitored: true,
              absoluteNumber: null,
              tvdbSeasonNumber: 1,
              tvdbEpisodeNumber: 3,
              tvdbEpisodeId: 203,
            },
          ],
        },
      ],
    });
    const kingsroad = harness.library
      .findEpisodesBySeries(series.id)
      .find((episode) => episode.title === "The Kingsroad");
    expect(kingsroad).toBeDefined();

    const feedRelease = {
      ...release,
      title: "Game.of.Thrones.S01E03.1080p.WEB-DL.x264-GROUP",
      category: "TV",
    };
    const indexers = {
      enabled: () => [{ id: harness.indexerId, name: "Fake", priority: 0, protocol: "torrent" }],
      adapterFor: () => ({
        supports: (): boolean => true,
        rssFeed: async (): Promise<(typeof feedRelease)[]> => [feedRelease],
      }),
      search: async (): Promise<(typeof feedRelease)[]> => [feedRelease],
    } as unknown as IndexerRegistry;

    const stats = await createJobHandlers("tv").rssSync({ ...jobContext(harness), indexers });

    expect(stats.grabbed).toBe(1);
    expect(harness.grabs[0]?.itemId).toBe(series.id);
    // TVDB S01E03 is TMDB S01E02 ("The Kingsroad").
    expect(harness.grabs[0]?.episodeId).toBe(kingsroad?.id);
  });

  test("TV handlers ignore movie items", async () => {
    const harness = boot();
    const context = { ...jobContext(harness), metadata: {} as MetadataProvider };

    const stats = await createJobHandlers("tv").backlogSearch(context);

    expect(stats.itemsSearched).toBe(0);
    expect(harness.grabs.length).toBe(0);
  });
});
