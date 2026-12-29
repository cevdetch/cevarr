/* eslint-disable import/max-dependencies -- the jobs run over the real stores and download service */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createGrabDecision,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type {
  DownloadRepository,
  DownloadService,
  IndexerRegistry,
  LibraryRepository,
  MetadataProvider,
  Release,
} from "../../src/core";
import { grabIfStillWanted } from "../../src/core/downloads/automatic-grab";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { JobHandlerDeps } from "../../src/core/modules";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];
const servers: { readonly stop: () => unknown }[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      await server.stop();
    }),
  );
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const HASH = "abcdef0123456789abcdef0123456789abcdef01";

function release(title: string): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: null,
    indexer: "Only",
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${HASH}`,
  };
}

interface Client {
  /** Bodies of the add requests that reached the client. */
  readonly added: string[];
  down: boolean;
  readonly port: number;
}

/** A client that takes a moment to add a torrent. */
function startClient(): Client {
  const added: string[] = [];
  const client = { added, down: false, port: 0 };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (client.down) {
        return new Response("Down", { status: 500 });
      }
      if (url.pathname === "/api/v2/auth/login") {
        return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
      }
      if (url.pathname === "/api/v2/torrents/info") {
        return Response.json([]);
      }
      if (url.pathname === "/api/v2/torrents/categories") {
        return Response.json({});
      }
      if (url.pathname === "/api/v2/torrents/add") {
        await Bun.sleep(50);
        added.push(await request.text());
      }
      return new Response("Ok.");
    },
  });
  servers.push(server);
  return Object.assign(client, { port: server.port ?? 0 });
}

interface Harness {
  readonly client: Client;
  readonly context: JobHandlerDeps;
  readonly service: DownloadService;
  readonly downloads: DownloadRepository;
  /** Series ids whose episodes were looked up. */
  readonly lookups: number[];
}

function boot(feed: readonly Release[]): Harness {
  const { db } = createTestDatabase("cevarr-grab-safety-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const client = startClient();
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const row = createIndexerRegistry(db, logger, settings).add({
    name: "Only",
    url: "http://only.test",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  const indexers = {
    enabled: () => [row],
    adapterFor: () => ({
      supports: (): boolean => true,
      rssFeed: async (): Promise<readonly Release[]> => feed,
    }),
    search: async (): Promise<readonly Release[]> => feed,
  } as unknown as IndexerRegistry;
  const lookups: number[] = [];
  const repository = createLibraryRepository(db);
  const library: LibraryRepository = {
    ...repository,
    findEpisodesBySeries: (itemId) => {
      lookups.push(itemId);
      return repository.findEpisodesBySeries(itemId);
    },
  };
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const seenReleases = createSeenReleases(db);
  downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: `http://localhost:${String(client.port)}`,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const grabDecision = createGrabDecision({
    db,
    library,
    releases,
    downloads,
    indexers,
    seenReleases,
    settings,
    logger,
  });
  const service = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
    grabDecision,
  });
  const context: JobHandlerDeps = {
    db,
    indexers,
    releases,
    downloadsService: service,
    library,
    seenReleases,
    grabDecision,
    logger,
    metadata: {} as MetadataProvider,
    settings,
  };
  return { client, context, service, downloads, lookups };
}

function addSeries(harness: Harness, episodeCount: number): number {
  const { library } = harness.context;
  const itemId = library.upsertItem({
    module: "tv",
    type: "series",
    title: "The Show",
    sortTitle: "The Show",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  }).id;
  library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: "2020-01-01",
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "Season 1",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: Array.from({ length: episodeCount }, (_value, index) => ({
          episodeNumber: index + 1,
          title: `Episode ${String(index + 1)}`,
          airDate: "2020-01-01",
          overview: "",
          stillPath: "",
          monitored: true,
          absoluteNumber: null,
        })),
      },
    ],
  });
  return itemId;
}

describe("automatic grabs", () => {
  test("a release already downloaded never reaches the client", async () => {
    const harness = boot([]);
    const itemId = addSeries(harness, 1);
    const title = "The.Show.S01E01.1080p.WEB-DL";
    const grab = { itemId, releaseTitle: title, link: release(title).link ?? "" };
    await harness.service.grab(grab);
    const [row] = harness.downloads.listDownloadsByItem(itemId);
    harness.downloads.updateDownload(row?.id ?? 0, { status: "imported" });
    createMediaFilesRepository(harness.context.db).createMediaFile({
      itemId,
      path: "/media/1.mkv",
      relativePath: "1.mkv",
      size: 1000,
      quality: null,
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: row?.id ?? null,
    });

    const sameHash = harness.service.grab({ ...grab, releaseTitle: "Another.Name" });
    const sameTitle = harness.service.grab({ ...grab, link: "http://only.test/file.torrent" });

    // Together, as either can be refused first.
    await Promise.all(
      [sameHash, sameTitle].map(async (refused) => {
        await expect(refused).rejects.toThrow("Release already grabbed.");
      }),
    );
    expect(harness.client.added).toHaveLength(1);
  });

  test("overlapping RSS and backlog runs give one download", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.WEB-DL")]);
    const itemId = addSeries(harness, 1);
    const handlers = createJobHandlers("tv");

    await Promise.all([handlers.rssSync(harness.context), handlers.backlogSearch(harness.context)]);

    expect(harness.client.added).toHaveLength(1);
    expect(harness.downloads.listDownloadsByItem(itemId)).toHaveLength(1);
  });

  test("a planned grab is dropped once its target stopped being wanted", async () => {
    const harness = boot([]);
    const itemId = addSeries(harness, 1);
    const planned = release("The.Show.S01E01.1080p.WEB-DL");
    const [grab] = harness.context.grabDecision.plan("tv", [planned]).grabs;
    await harness.service.grab({
      itemId,
      releaseTitle: "The.Show.S01E01.1080p.BluRay",
      link: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
      episodeId: grab?.target.episodeId ?? null,
    });

    const grabbed =
      grab !== undefined &&
      (await grabIfStillWanted(
        { grabDecision: harness.context.grabDecision, downloadsService: harness.service },
        grab,
      ));

    expect(grab).toBeDefined();
    expect(grabbed).toBeNull();
    expect(harness.client.added).toHaveLength(1);
  });

  test("RSS tries a release again when the client was down", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.WEB-DL")]);
    addSeries(harness, 1);
    const handlers = createJobHandlers("tv");

    harness.client.down = true;
    const first = await handlers.rssSync(harness.context);
    harness.client.down = false;
    const second = await handlers.rssSync(harness.context);

    expect(first.grabbed).toBe(0);
    expect(second.grabbed).toBe(1);
  });

  test("a run over 200 seen releases looks up a series' episodes once", async () => {
    const feed = Array.from({ length: 200 }, (_value, index) => release(`The.Show.S01E01.720p.HDTV-${String(index)}`));
    const harness = boot(feed);
    const itemId = addSeries(harness, 1);
    const handlers = createJobHandlers("tv");
    await handlers.rssSync(harness.context);

    harness.lookups.length = 0;
    await handlers.rssSync(harness.context);

    expect(harness.lookups).toEqual([itemId]);
  });
});
