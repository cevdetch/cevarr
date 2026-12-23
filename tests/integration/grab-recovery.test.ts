/* eslint-disable import/max-dependencies -- grabs and imports run over the real stores and services */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Elysia } from "elysia";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createGrabDecision,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
  type DownloadRepository,
  type DownloadService,
  type IndexerRegistry,
  type LibraryRepository,
  type MetadataProvider,
  type Release,
} from "../../src/core";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { JobHandlerDeps } from "../../src/core/modules";
import { listSnapshots } from "../../src/core/undo";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withUndoRoutes } from "../../src/ui/routes/undo-routes";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];
const directories: string[] = [];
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
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function hashOf(digit: string): string {
  return digit.repeat(40);
}

function release(title: string, digit: string): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: `${title}-${digit}`,
    indexer: "Only",
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${hashOf(digit)}`,
  };
}

interface Client {
  /** Bodies of the add requests that reached the client. */
  readonly added: string[];
  /** Hashes the client turns down, and hashes it fails on without saying why. */
  readonly refused: Set<string>;
  readonly broken: Set<string>;
  readonly torrents: Map<string, Record<string, unknown>>;
  readonly url: string;
}

function startClient(): Client {
  const added: string[] = [];
  const refused = new Set<string>();
  const broken = new Set<string>();
  const torrents = new Map<string, Record<string, unknown>>();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
      }
      if (pathname === "/api/v2/torrents/info") {
        return Response.json([...torrents.values()]);
      }
      if (pathname === "/api/v2/torrents/categories") {
        return Response.json({});
      }
      if (pathname === "/api/v2/torrents/add") {
        const body = await request.text();
        await Bun.sleep(20);
        added.push(body);
        if ([...broken].some((hash) => body.includes(hash))) {
          return new Response("Error", { status: 500 });
        }
        if ([...refused].some((hash) => body.includes(hash))) {
          return new Response("Fails.");
        }
      }
      return new Response("Ok.");
    },
  });
  servers.push(server);
  return { added, refused, broken, torrents, url: `http://localhost:${String(server.port)}` };
}

interface Harness {
  readonly db: Database;
  readonly client: Client;
  readonly context: JobHandlerDeps;
  readonly service: DownloadService;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly directory: string;
  readonly rootFolderId: number;
}

function boot(feed: readonly Release[] = []): Harness {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-grab-recovery-"));
  directories.push(directory);
  const { db } = createTestDatabase("cevarr-grab-recovery-");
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
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const seenReleases = createSeenReleases(db);
  downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: client.url,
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
    indexers,
    settings,
    logger,
    grabDecision,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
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
  const root = library.addRootFolder("tv", path.join(directory, "tv"));
  mkdirSync(path.join(directory, "tv"));
  return { db, client, context, service, downloads, library, directory, rootFolderId: root.id };
}

/** A monitored one-season series; returns its item and episode ids. */
function addSeries(
  harness: Harness,
  episodeCount: number,
): { readonly itemId: number; readonly episodes: readonly number[] } {
  const { library } = harness;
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
    rootFolderId: harness.rootFolderId,
    folderPath: "",
    status: "wanted",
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
          title: `Part ${String(index + 1)}`,
          airDate: "2020-01-01",
          overview: "",
          stillPath: "",
          monitored: true,
          absoluteNumber: null,
        })),
      },
    ],
  });
  return { itemId, episodes: library.findEpisodesBySeries(itemId).map((row) => row.id) };
}

/** Finishes the torrent of `digit` with one video file and lets the poll import it. */
async function finish(harness: Harness, digit: string, fileName: string): Promise<void> {
  const folder = path.join(harness.directory, "downloads", digit);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, fileName), digit);
  harness.client.torrents.set(digit, {
    hash: hashOf(digit),
    name: digit,
    state: "uploading",
    progress: 1,
    size: 1,
    save_path: path.join(harness.directory, "downloads"),
    content_path: folder,
  });
  await harness.service.poll();
}

interface LibraryFile {
  readonly path: string;
  readonly episodes: readonly number[];
}

function libraryFiles(harness: Harness): LibraryFile[] {
  return harness.db
    .query<{ path: string; episodes: string | null }, []>(
      `SELECT m.relative_path AS path,
              (SELECT group_concat(episode_id) FROM episode_files WHERE media_file_id = m.id) AS episodes
       FROM media_files m ORDER BY m.relative_path`,
    )
    .all()
    .map((row) => ({
      path: row.path,
      episodes: (row.episodes?.split(",") ?? [])
        .map(Number)
        .toSorted((left, right) => left - right),
    }));
}

async function grabEpisode(
  harness: Harness,
  target: { readonly itemId: number; readonly episodeId: number | undefined },
  chosen: Release,
): Promise<void> {
  await harness.service.grab({
    itemId: target.itemId,
    releaseTitle: chosen.title,
    link: chosen.link ?? "",
    ...(target.episodeId === undefined ? {} : { episodeId: target.episodeId }),
  });
}

describe("a file holding several episodes", () => {
  test("is linked to each one and survives an upgrade of the first", async () => {
    const harness = boot();
    const { itemId, episodes } = addSeries(harness, 2);
    const [first] = episodes;
    const releases = createReleasesRepository(harness.db);
    const profile = releases.createQualityProfile({
      name: "1080p",
      mediaType: "tv",
      qualities: [
        { resolution: "1080p", source: "WEB-DL" },
        { resolution: "720p", source: "WEB-DL" },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    releases.setItemQualityProfile(itemId, profile.id);
    const double = release("The.Show.S01E01-E02.720p.WEB-DL", "a");
    await grabEpisode(harness, { itemId, episodeId: first }, double);
    await finish(harness, "a", "The.Show.S01E01-E02.720p.WEB-DL.mkv");

    const [imported] = libraryFiles(harness);
    expect(imported?.episodes).toEqual([...episodes]);
    expect(imported?.path).toContain("S01E01-E02");
    expect(harness.context.grabDecision.wantedTargets(itemId)).toEqual([]);

    const better = release("The.Show.S01E01.1080p.WEB-DL", "b");
    await grabEpisode(harness, { itemId, episodeId: first }, better);
    await finish(harness, "b", "The.Show.S01E01.1080p.WEB-DL.mkv");

    const files = libraryFiles(harness);
    expect(files).toHaveLength(2);
    const kept = files.find((entry) => entry.path === imported?.path);
    expect(kept?.episodes).toContain(episodes[1] ?? 0);
    expect(existsSync(path.join(harness.directory, "tv", imported?.path ?? ""))).toBe(true);
  });

  test("takes the episodes from the release title when the file names none", async () => {
    const harness = boot();
    const { itemId, episodes } = addSeries(harness, 2);
    const double = release("The.Show.S01E01E02.1080p.WEB-DL", "a");

    await grabEpisode(harness, { itemId, episodeId: episodes[0] }, double);
    await finish(harness, "a", "video.mkv");

    expect(libraryFiles(harness).map((entry) => entry.episodes)).toEqual([[...episodes]]);
    expect(harness.context.grabDecision.wantedTargets(itemId)).toEqual([]);
  });
});

describe("files that cannot be placed", () => {
  test("keep their name and never overwrite each other", async () => {
    const harness = boot();
    const { itemId } = addSeries(harness, 1);
    const name = "The.Show.S05E05.1080p.WEB-DL.mkv";

    await grabEpisode(
      harness,
      { itemId, episodeId: undefined },
      release("The.Show.S05.1080p.WEB-DL", "a"),
    );
    await finish(harness, "a", name);
    await grabEpisode(
      harness,
      { itemId, episodeId: undefined },
      release("The.Show.S05.1080p.BluRay", "b"),
    );
    await finish(harness, "b", name);

    expect(libraryFiles(harness)).toEqual([
      { path: "The Show/The.Show.S05E05.1080p.WEB-DL (2).mkv", episodes: [] },
      { path: "The Show/The.Show.S05E05.1080p.WEB-DL.mkv", episodes: [] },
    ]);
  });

  test("an unlinked S00E00 file leaves the series with nothing wanted", () => {
    const harness = boot();
    const { itemId } = addSeries(harness, 2);
    createMediaFilesRepository(harness.db).createMediaFile({
      itemId,
      path: "/media/The Show - S00E00.mkv",
      relativePath: "The Show - S00E00.mkv",
      size: 1,
      quality: null,
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });

    expect(harness.context.grabDecision.wantedTargets(itemId)).toEqual([]);
  });
});

describe("automatic grabs after a setback", () => {
  test("a torrent already downloaded is not planned under another title", async () => {
    const harness = boot();
    const { itemId, episodes } = addSeries(harness, 1);
    const earlier = release("The.Show.S01E01.1080p.WEB-DL", "a");
    await grabEpisode(harness, { itemId, episodeId: episodes[0] }, earlier);
    const [row] = harness.downloads.listDownloadsByItem(itemId);
    harness.downloads.updateDownload(row?.id ?? 0, { status: "deleted" });

    const renamed = {
      ...release("The.Show.S01E01.1080p.BluRay", "b"),
      infohash: hashOf("a").toUpperCase(),
    };
    const plan = harness.context.grabDecision.plan("tv", [renamed]);

    expect(plan.grabs).toEqual([]);
  });

  test("the next release is tried when the client turns one down", async () => {
    const harness = boot([
      release("The.Show.S01E01.1080p.BluRay", "a"),
      release("The.Show.S01E01.1080p.WEB-DL", "b"),
    ]);
    harness.client.refused.add(hashOf("a"));
    const { itemId } = addSeries(harness, 1);

    const result = await createJobHandlers("tv").rssSync(harness.context);

    expect(result.grabbed).toBe(1);
    expect(harness.client.added).toHaveLength(2);
    expect(harness.downloads.listDownloadsByItem(itemId).map((row) => row.clientId)).toEqual([
      hashOf("b"),
    ]);
  });

  test("no other release is tried when the client may have added one", async () => {
    const harness = boot([
      release("The.Show.S01E01.1080p.BluRay", "a"),
      release("The.Show.S01E01.1080p.WEB-DL", "b"),
    ]);
    harness.client.broken.add(hashOf("a"));
    const { itemId } = addSeries(harness, 1);

    const result = await createJobHandlers("tv").rssSync(harness.context);

    expect(result.grabbed).toBe(0);
    expect(harness.client.added).toHaveLength(1);
    expect(harness.downloads.listDownloadsByItem(itemId)).toEqual([]);
  });

  test("a season pack under way holds back every episode", async () => {
    const harness = boot();
    const { itemId, episodes } = addSeries(harness, 2);
    const pack = grabEpisode(
      harness,
      { itemId, episodeId: undefined },
      release("The.Show.S01.1080p.WEB-DL", "a"),
    );
    const episode = harness.service.grab({
      itemId,
      episodeId: episodes[1] ?? 0,
      releaseTitle: "The.Show.S01E02.1080p.WEB-DL",
      link: release("", "b").link ?? "",
      automatic: true,
    });

    await expect(episode).rejects.toThrow();
    await pack;

    expect(harness.client.added).toHaveLength(1);
  });
});

/** A failed download of the first episode, and a feed holding a replacement for it. */
async function failedDownload(harness: Harness): Promise<{ itemId: number; id: number }> {
  const { itemId, episodes } = addSeries(harness, 1);
  await grabEpisode(
    harness,
    { itemId, episodeId: episodes[0] },
    release("The.Show.S01E01.720p.HDTV", "a"),
  );
  const [row] = harness.downloads.listDownloadsByItem(itemId);
  const id = row?.id ?? 0;
  harness.downloads.updateDownload(id, { status: "failed" });
  return { itemId, id };
}

describe("retrying a download", () => {
  test("is refused while another download of the episode is in flight", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.WEB-DL", "c")]);
    const { itemId, id } = await failedDownload(harness);
    const [row] = harness.downloads.listDownloadsByItem(itemId);
    await grabEpisode(
      harness,
      { itemId, episodeId: row?.episodeId ?? 0 },
      release("The.Show.S01E01.1080p.BluRay", "b"),
    );

    const result = await harness.service.retryDownload(id);

    expect(result.grabbed).toBe(false);
    expect(result.reason).toBe("Another download for the same title is in progress.");
    expect(harness.downloads.findDownload(id)?.status).toBe("failed");
    expect(harness.client.added).toHaveLength(2);
  });

  test("in bulk keeps a replaced row out of flight, also after undo", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.WEB-DL", "b")]);
    const { id } = await failedDownload(harness);
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const settings = createSettingsService(harness.db, APP_SETTINGS);
    const deps = {
      logger,
      settings,
      library: harness.library,
      downloads: harness.downloads,
      downloadsService: harness.service,
    };
    const form = new FormData();
    form.append("action", "retry");
    form.append("ids", String(id));

    await downloadsRoutes(deps).handle(
      new Request("http://localhost/queue/bulk", { method: "POST", body: form }),
    );
    expect(harness.downloads.findDownload(id)?.status).toBe("deleted");

    const snapshot = listSnapshots().findLast(
      (entry) => entry.kind === "download" && entry.title === "The.Show.S01E01.720p.HDTV",
    );
    await withUndoRoutes(new Elysia(), { ...deps, db: harness.db }).handle(
      new Request(`http://localhost/undo/${snapshot?.token ?? ""}`, { method: "POST" }),
    );
    expect(harness.downloads.findDownload(id)?.status).toBe("failed");
  });
});
