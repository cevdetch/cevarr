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
} from "../../src/core";
import type {
  DownloadRepository,
  DownloadService,
  IndexerRegistry,
  LibraryRepository,
  MetadataProvider,
  Release,
} from "../../src/core";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { createJobHandlers } from "../../src/core/job-handlers";
import type { DownloadsDeps, JobHandlerDeps } from "../../src/core/modules";
import { listSnapshots } from "../../src/core/undo";
import { handOverFailure } from "../../src/core/search-and-grab";
import { AlreadyGrabbedError } from "../../src/core/downloads/already-grabbed-error";
import { createQbittorrentAdapter } from "../../src/core/downloads/qbittorrent";
import { isOvertaken } from "../../src/ui/routes/undo-overtaken";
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
  /** Runs while the client is being asked for its torrents. */
  onList?: () => void;
  /** Runs while the client is adding a torrent. */
  onAdd?: () => void;
  /** Runs while the client is carrying out any other request, named by its path. */
  onCommand?: (pathname: string) => void;
  /** Set to turn down every login. */
  locked?: boolean;
  readonly url: string;
}

function startClient(): Client {
  const added: string[] = [];
  const refused = new Set<string>();
  const broken = new Set<string>();
  const torrents = new Map<string, Record<string, unknown>>();
  const hooks: Pick<Client, "onList" | "onAdd" | "onCommand" | "locked"> = {};
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        if (hooks.locked === true) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
      }
      if (pathname === "/api/v2/torrents/info") {
        hooks.onList?.();
        return Response.json([...torrents.values()]);
      }
      if (pathname === "/api/v2/torrents/categories") {
        return Response.json({});
      }
      if (pathname === "/api/v2/torrents/add") {
        const body = await request.text();
        await Bun.sleep(20);
        added.push(body);
        hooks.onAdd?.();
        if ([...broken].some((hash) => body.includes(hash))) {
          return new Response("Error", { status: 500 });
        }
        if ([...refused].some((hash) => body.includes(hash))) {
          return new Response("Fails.");
        }
      } else {
        hooks.onCommand?.(pathname);
      }
      return new Response("Ok.");
    },
  });
  servers.push(server);
  const url = `http://localhost:${String(server.port)}`;
  return Object.assign(hooks, { added, refused, broken, torrents, url });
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
  /** Set `broken` to make every search fail. */
  readonly search: { broken: boolean };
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
  const search = { broken: false };
  const indexers = {
    enabled: () => [row],
    findById: () => row,
    adapterFor: () => ({
      supports: (): boolean => true,
      rssFeed: async (): Promise<readonly Release[]> => feed,
    }),
    search: async (): Promise<readonly Release[]> => {
      if (search.broken) {
        throw new Error("indexer down");
      }
      return feed;
    },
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
  return {
    db,
    client,
    context,
    service,
    downloads,
    library,
    directory,
    rootFolderId: root.id,
    search,
  };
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
      episodes: (row.episodes?.split(",") ?? []).map(Number).toSorted((left, right) => left - right),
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

    await grabEpisode(harness, { itemId, episodeId: undefined }, release("The.Show.S05.1080p.WEB-DL", "a"));
    await finish(harness, "a", name);
    await grabEpisode(harness, { itemId, episodeId: undefined }, release("The.Show.S05.1080p.BluRay", "b"));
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

/** Imports the only episode from torrent "a", then loses the file. */
async function importAndLose(): Promise<{
  readonly harness: Harness;
  readonly target: { readonly itemId: number; readonly episodeId: number | undefined };
  readonly chosen: Release;
}> {
  const harness = boot();
  const { itemId, episodes } = addSeries(harness, 1);
  const target = { itemId, episodeId: episodes[0] };
  const chosen = release("The.Show.S01E01.1080p.WEB-DL", "a");
  await grabEpisode(harness, target, chosen);
  await finish(harness, "a", "The.Show.S01E01.1080p.WEB-DL.mkv");
  // While the file is there, the release is neither planned nor grabbed again.
  expect(harness.context.grabDecision.plan("tv", [chosen], { itemId }).grabs).toEqual([]);
  await expect(grabEpisode(harness, target, chosen)).rejects.toThrow(AlreadyGrabbedError);

  const files = createMediaFilesRepository(harness.db);
  const [file] = files.findMediaFilesByItem(itemId);
  rmSync(file?.path ?? "");
  files.deleteMediaFile(file?.id ?? 0);
  expect(harness.context.grabDecision.plan("tv", [chosen], { itemId }).grabs).toHaveLength(1);
  return { harness, target, chosen };
}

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

  test("a release whose files were deleted is imported again from the torrent in the client", async () => {
    const { harness, target, chosen } = await importAndLose();

    await grabEpisode(harness, target, chosen);

    expect(harness.client.added).toHaveLength(1);
    await expect(grabEpisode(harness, target, chosen)).rejects.toThrow(AlreadyGrabbedError);
    await harness.service.poll();
    expect(libraryFiles(harness).map((entry) => entry.episodes)).toEqual([[target.episodeId ?? 0]]);
    expect(harness.downloads.listDownloadsByItem(target.itemId).map((row) => row.status)).toEqual(["imported"]);
  });

  test("a release whose files and torrent are gone is downloaded again", async () => {
    const { harness, target, chosen } = await importAndLose();
    harness.client.torrents.clear();

    await grabEpisode(harness, target, chosen);

    expect(harness.client.added).toHaveLength(2);
    expect(
      harness.downloads
        .listDownloadsByItem(target.itemId)
        .map((row) => row.status)
        .toSorted(),
    ).toEqual(["grabbed", "imported"]);
  });

  test("a release replaced by a better one stays used", async () => {
    const harness = boot();
    const { itemId, episodes } = addSeries(harness, 1);
    const target = { itemId, episodeId: episodes[0] };
    const first = release("The.Show.S01E01.720p.WEB-DL", "a");
    await grabEpisode(harness, target, first);
    await finish(harness, "a", "The.Show.S01E01.720p.WEB-DL.mkv");
    await grabEpisode(harness, target, release("The.Show.S01E01.1080p.WEB-DL", "b"));
    await finish(harness, "b", "The.Show.S01E01.1080p.WEB-DL.mkv");

    expect(libraryFiles(harness)).toHaveLength(1);
    expect(harness.downloads.lostImports(itemId).size).toBe(0);
    await expect(grabEpisode(harness, target, first)).rejects.toThrow(AlreadyGrabbedError);
  });

  test("the next release is tried when the client turns one down", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.BluRay", "a"), release("The.Show.S01E01.1080p.WEB-DL", "b")]);
    harness.client.refused.add(hashOf("a"));
    const { itemId } = addSeries(harness, 1);

    const result = await createJobHandlers("tv").rssSync(harness.context);

    expect(result.grabbed).toBe(1);
    expect(harness.client.added).toHaveLength(2);
    expect(harness.downloads.listDownloadsByItem(itemId).map((row) => row.clientId)).toEqual([hashOf("b")]);
  });

  test("no other release is tried when the client may have added one", async () => {
    const harness = boot([release("The.Show.S01E01.1080p.BluRay", "a"), release("The.Show.S01E01.1080p.WEB-DL", "b")]);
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
    const pack = grabEpisode(harness, { itemId, episodeId: undefined }, release("The.Show.S01.1080p.WEB-DL", "a"));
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
  await grabEpisode(harness, { itemId, episodeId: episodes[0] }, release("The.Show.S01E01.720p.HDTV", "a"));
  const [row] = harness.downloads.listDownloadsByItem(itemId);
  const id = row?.id ?? 0;
  harness.downloads.updateDownload(id, { status: "failed", error: "qBittorrent state: error" });
  return { itemId, id };
}

/** Where a release for a failed download is chosen by hand. */
function manualSearchOf(harness: Harness, { itemId, id }: { readonly itemId: number; readonly id: number }): string {
  return `/tv/${String(itemId)}/search?episode=${String(harness.downloads.findDownload(id)?.episodeId)}`;
}

function queueDeps(harness: Harness): DownloadsDeps {
  return {
    logger: createLogger({ level: "error", sink: discardLogLine }),
    settings: createSettingsService(harness.db, APP_SETTINGS),
    library: harness.library,
    downloads: harness.downloads,
    downloadsService: harness.service,
    search: harness.context,
  };
}

/** Posts a queue form and returns the flash it leaves. */
async function postQueue(
  harness: Harness,
  route: string,
  fields: readonly (readonly [string, string])[] = [],
): Promise<string> {
  const form = new FormData();
  for (const [name, value] of fields) {
    form.append(name, value);
  }
  const response = await downloadsRoutes(queueDeps(harness)).handle(
    new Request(`http://localhost${route}`, { method: "POST", body: form }),
  );
  expect(response.status).toBe(303);
  return decodeURIComponent(response.headers.get("set-cookie")?.split(";")[0] ?? "");
}

async function undoLast(harness: Harness, title: string): Promise<string> {
  const snapshot = listSnapshots().findLast((entry) => entry.kind === "download" && entry.title === title);
  const response = await withUndoRoutes(new Elysia(), {
    ...queueDeps(harness),
    db: harness.db,
  }).handle(new Request(`http://localhost/undo/${snapshot?.token ?? ""}`, { method: "POST" }));
  return decodeURIComponent(response.headers.get("set-cookie")?.split(";")[0] ?? "");
}

/** How many History entries of a kind there are. */
function events(harness: Harness, eventType: string): number {
  return (
    harness.db
      .query<{ total: number }, [string]>("SELECT COUNT(*) AS total FROM history WHERE event_type = ?")
      .get(eventType)?.total ?? 0
  );
}

/** Whether Undo history still offers the latest change to a download. */
function offered(harness: Harness, title: string): boolean {
  const latest = listSnapshots().findLast((entry) => entry.kind === "download" && entry.title === title);
  return listSnapshots(isOvertaken(harness.db)).some((entry) => entry.token === latest?.token);
}

const REPLACEMENT = "The.Show.S01E01.1080p.WEB-DL";
const ORIGINAL = "The.Show.S01E01.720p.HDTV";

describe("a retry that cannot go ahead", () => {
  const unchanged = { status: "failed", error: "qBittorrent state: error", attempts: 0 };

  test.each([
    ["no download client is enabled", "UPDATE download_clients SET enabled = 0"],
    ["there is no download client", "PRAGMA foreign_keys = OFF; DELETE FROM download_clients"],
  ])("changes nothing when %s", async (_case, sql) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.db.run(sql);
    const before = listSnapshots().length;

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain('"type":"error"');
    expect(flash).toContain(`${ORIGINAL} was left as it was: no download client is enabled.`);
    expect(flash).toContain("/settings?section=download-clients");
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
    expect(harness.client.added).toHaveLength(1);
    expect(listSnapshots()).toHaveLength(before);
  });

  test("changes nothing when the download's client is disabled", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.db.run("UPDATE download_clients SET enabled = 0");
    harness.downloads.createDownloadClient({
      name: "Second",
      type: "qbittorrent",
      baseUrl: harness.client.url,
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain("its download client is disabled");
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
    expect(harness.client.added).toHaveLength(1);
  });

  test.each([
    ["refused", "the download client refused", true],
    ["broken", "answered with an error", false],
  ] as const)("keeps the failure when the client is %s", async (state, cause, byHand) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { itemId, id } = await failedDownload(harness);
    harness.client[state].add(hashOf("b"));

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain('"type":"error"');
    expect(flash).toContain(cause);
    expect(flash).not.toContain("Could not grab the replacement release");
    // Another release helps after a refusal; an unclear answer is checked in the client first.
    expect(flash.includes(`"href":"${manualSearchOf(harness, { itemId, id })}"`)).toBe(byHand);
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
  });

  test("keeps the failure when the replacement is already in the queue", async () => {
    // The same torrent as the other download's, under another name.
    const harness = boot([release(REPLACEMENT, "c")]);
    const { id } = await failedDownload(harness);
    harness.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Another.Release",
      clientId: hashOf("c"),
      category: "tv",
      status: "downloading",
      size: 0,
    });

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain("is already in the queue");
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
  });

  test("keeps the failure when there is no replacement", async () => {
    const harness = boot([]);
    const { itemId, id } = await failedDownload(harness);

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain("no replacement release was found");
    expect(flash).toContain(`{"href":"${manualSearchOf(harness, { itemId, id })}","label":"Manual search"}`);
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
  });

  test.each([
    ["refused", `The download client refused "${REPLACEMENT}".`],
    [
      "broken",
      `The download client answered with an error while adding "${REPLACEMENT}" (HTTP 500). Check the client's queue before trying again, so nothing is downloaded twice.`,
    ],
  ] as const)("block and search again says so when the client is %s", async (state, cause) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client[state].add(hashOf("b"));

    const flash = await postQueue(harness, `/queue/${String(id)}/delete`, [["block", "true"]]);

    expect(flash).toContain('"type":"error"');
    expect(flash).toContain(JSON.stringify(cause).slice(1, -1));
  });

  test("block and search again names the next step when nothing replaces it", async () => {
    const harness = boot([release(ORIGINAL, "a")]);
    const { id } = await failedDownload(harness);

    const flash = await postQueue(harness, `/queue/${String(id)}/delete`, [["block", "true"]]);

    expect(flash).toContain("All were rejected");
    expect(flash).toContain("Manual search on the item page can look further.");
  });

  test("in bulk says why and links to the client settings", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const flash = await postQueue(harness, "/queue/bulk", [
      ["action", "retry"],
      ["ids", String(id)],
    ]);

    expect(flash).toContain('"type":"error"');
    expect(flash).toContain("No other release was searched for: no download client is enabled.");
    expect(flash).toContain("/settings?section=download-clients");
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
  });

  test("leaves a download in place when block and search again has no client", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.db.run("UPDATE download_clients SET enabled = 0");

    const flash = await postQueue(harness, `/queue/${String(id)}/delete`, [["block", "true"]]);

    expect(flash).toContain('"type":"error"');
    expect(flash).toContain(`${ORIGINAL} was not removed: no download client is enabled.`);
    expect(flash).toContain("/settings?section=download-clients");
    expect(harness.downloads.findDownload(id)).toMatchObject(unchanged);
    expect(createReleasesRepository(harness.db).isBlocklisted(ORIGINAL)).toBe(false);
  });
});

function queuedRetry(harness: Harness): number {
  const { id } = harness.downloads.createDownload({
    itemId: null,
    episodeId: null,
    indexerId: null,
    downloadClientId: 1,
    releaseTitle: "Unlinked.Release",
    clientId: hashOf("d"),
    category: "tv",
    status: "failed",
    size: 0,
  });
  harness.downloads.updateDownload(id, { error: "qBittorrent state: error" });
  harness.client.torrents.set(hashOf("d"), { hash: hashOf("d") });
  return id;
}

/** The three ways a retry ends up with no other release to grab. */
const NOTHING_TO_GRAB = [
  {
    name: "no replacement is found",
    async prepare(harness: Harness): Promise<number> {
      const { id } = await failedDownload(harness);
      return id;
    },
    hash: hashOf("a"),
    watched: "No better release was found, so the same download is being watched again.",
    failure: "none",
    gone: "no replacement release was found, and the download is no longer in the client. Try Manual search on the item page, or try again later.",
  },
  {
    name: "the search fails",
    async prepare(harness: Harness): Promise<number> {
      const { id } = await failedDownload(harness);
      harness.search.broken = true;
      return id;
    },
    hash: hashOf("a"),
    watched: "The search failed, so the same download is being watched again.",
    failure: "search",
    gone: "the search failed, and the download is no longer in the client. Check Settings → Indexers, then try again.",
  },
  {
    name: "there is no item to search for",
    async prepare(harness: Harness): Promise<number> {
      const id = queuedRetry(harness);
      harness.client.torrents.clear();
      return id;
    },
    hash: hashOf("d"),
    watched: "The same download is being watched again.",
    failure: "none",
    gone: "the download is no longer in the client, and there is no item to search for.",
  },
] as const;

describe.each(NOTHING_TO_GRAB)("a retry when $name", (miss) => {
  const failed = { status: "failed", error: "qBittorrent state: error", attempts: 0 };

  test("watches the torrent the client still lists, and can be undone", async () => {
    const harness = boot();
    const id = await miss.prepare(harness);
    // Clients may report hashes in either case.
    harness.client.torrents.set(miss.hash, { hash: miss.hash.toUpperCase() });
    const title = harness.downloads.findDownload(id)?.releaseTitle ?? "";
    const added = harness.client.added.length;

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain('"type":"info"');
    expect(flash).toContain(miss.watched);
    expect(flash).toContain('"label":"Undo"');
    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "grabbed",
      error: "",
      attempts: 1,
    });
    expect(harness.client.added).toHaveLength(added);

    await undoLast(harness, title);

    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "failed",
      error: "qBittorrent state: error",
    });
  });

  test("stays failed when the torrent is gone from the client", async () => {
    const harness = boot();
    const id = await miss.prepare(harness);

    const result = await harness.service.retryDownload(id);

    expect(result).toMatchObject({ grabbed: false, failure: miss.failure, reason: miss.gone });
    expect(harness.downloads.findDownload(id)).toMatchObject(failed);
  });

  test("stays failed when the client does not answer", async () => {
    const harness = boot();
    const id = await miss.prepare(harness);
    harness.db.run("UPDATE download_clients SET base_url = 'http://127.0.0.1:1'");

    const result = await harness.service.retryDownload(id);

    expect(result.failure).toBe("unreachable");
    expect(result.reason).toContain("the download client could not be reached");
    expect(harness.downloads.findDownload(id)).toMatchObject(failed);
  });
});

/** Posts to the queue or to Undo; tells where that leads and what it says. */
async function send(harness: Harness, route: string): Promise<{ location: string | null; flash: string }> {
  const app = withUndoRoutes(new Elysia(), { ...queueDeps(harness), db: harness.db }).use(
    downloadsRoutes(queueDeps(harness)),
  );
  const response = await app.handle(new Request(`http://localhost${route}`, { method: "POST" }));
  return {
    location: response.headers.get("location"),
    flash: decodeURIComponent(response.headers.get("set-cookie")?.split(";")[0] ?? ""),
  };
}

describe("the filter of the queue", () => {
  const FILTERED = "/queue?status=failed";

  test("is in every form of a row, and a failed one leads to its manual search", async () => {
    const harness = boot();
    const { itemId, id } = await failedDownload(harness);

    const response = await downloadsRoutes(queueDeps(harness)).handle(new Request(`http://localhost${FILTERED}`));
    const html = await response.text();

    for (const action of ["retry", "resume", "delete"]) {
      expect(html).toContain(`action="/queue/${String(id)}/${action}?status=failed"`);
    }
    expect(html).toContain(`href="${manualSearchOf(harness, { itemId, id })}"`);
  });

  test.each(["retry", "resume", "delete"])("is kept by %s and by its undo", async (action) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client.torrents.set(hashOf("a"), { hash: hashOf("a") });

    const changed = await send(harness, `/queue/${String(id)}/${action}?status=failed`);
    const undo = /\/undo\/[\w-]+\?status=failed/u.exec(changed.flash)?.[0] ?? "";
    const undone = await send(harness, undo);

    expect(changed.location).toBe(FILTERED);
    expect(undone.location).toBe(FILTERED);
    expect(harness.downloads.findDownload(id)?.status).toBe("failed");
  });

  test("is left out when it is no filter", async () => {
    const harness = boot();
    const { id } = await failedDownload(harness);
    const query = new URLSearchParams({ status: "failed&next=//elsewhere" });

    const { location } = await send(harness, `/queue/${String(id)}/pause?${query.toString()}`);

    expect(location).toBe("/queue");
  });
});

describe("undoing a download change", () => {
  test("after a retry brings back the failure and its reason", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    await postQueue(harness, `/queue/${String(id)}/retry`);
    expect(harness.downloads.findDownload(id)?.status).toBe("deleted");

    await undoLast(harness, ORIGINAL);

    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "failed",
      error: "qBittorrent state: error",
    });
  });

  test("after a queued retry brings back the reason", async () => {
    const harness = boot();
    const id = queuedRetry(harness);
    await postQueue(harness, `/queue/${String(id)}/retry`);

    await undoLast(harness, "Unlinked.Release");

    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "failed",
      error: "qBittorrent state: error",
    });
  });

  test("keeps the reason of a later failure", async () => {
    const harness = boot();
    const id = queuedRetry(harness);
    await postQueue(harness, `/queue/${String(id)}/retry`);
    harness.service.failDownload(id, "Stalled download timeout (1440min)");

    await undoLast(harness, "Unlinked.Release");

    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "failed",
      error: "Stalled download timeout (1440min)",
    });
  });

  test("after resuming a failed download keeps its reason", async () => {
    const harness = boot();
    const id = queuedRetry(harness);
    await postQueue(harness, `/queue/${String(id)}/resume`);

    await undoLast(harness, "Unlinked.Release");

    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "failed",
      error: "qBittorrent state: error",
    });
  });
});

describe("retrying a download", () => {
  test("is refused when another grab starts while the client is asked", async () => {
    const harness = boot();
    const { itemId, id } = await failedDownload(harness);
    harness.client.torrents.set(hashOf("a"), { hash: hashOf("a") });
    harness.client.onList = (): void => {
      harness.downloads.createDownload({
        itemId,
        episodeId: harness.downloads.findDownload(id)?.episodeId ?? null,
        indexerId: null,
        downloadClientId: 1,
        releaseTitle: "Another.Release",
        clientId: hashOf("c"),
        category: "tv",
        status: "downloading",
        size: 0,
      });
    };

    const result = await harness.service.retryDownload(id);

    expect(result.reason).toBe("Another download for the same title is in progress.");
    expect(harness.downloads.findDownload(id)?.status).toBe("failed");
  });

  test("leaves a download alone that was removed while the client is asked", async () => {
    const harness = boot();
    const { id } = await failedDownload(harness);
    harness.client.torrents.set(hashOf("a"), { hash: hashOf("a") });
    harness.client.onList = (): void => {
      harness.downloads.updateDownload(id, { status: "deleted" });
    };

    const result = await harness.service.retryDownload(id);

    expect(result.failure).toBe("changed");
    expect(harness.downloads.findDownload(id)?.status).toBe("deleted");
  });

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

    await downloadsRoutes(deps).handle(new Request("http://localhost/queue/bulk", { method: "POST", body: form }));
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

describe("a download changed while its replacement is grabbed", () => {
  test.each(["downloading", "completed"])("keeps a row that is %s and says both are in the queue", async (status) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client.onAdd = (): void => {
      harness.downloads.updateDownload(id, { status });
    };

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain(`Grabbed ${REPLACEMENT}.`);
    expect(flash).toContain("so both are in the queue.");
    expect(flash).not.toContain('"label":"Undo"');
    expect(harness.downloads.findDownload(id)).toMatchObject({
      status,
      error: "qBittorrent state: error",
    });
    expect(events(harness, "retry")).toBe(1);
  });

  test("leaves a removed row removed", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client.onAdd = (): void => {
      harness.downloads.updateDownload(id, { status: "deleted" });
    };

    const flash = await postQueue(harness, "/queue/bulk", [
      ["action", "retry"],
      ["ids", String(id)],
    ]);

    expect(flash).toContain("1 grabbed one.");
    expect(flash).toContain(`${ORIGINAL} was changed meanwhile and was left as it is.`);
    expect(harness.downloads.findDownload(id)).toMatchObject({
      status: "deleted",
      error: "qBittorrent state: error",
    });
  });
});

/** A running download of the first episode. */
async function runningDownload(harness: Harness): Promise<{ id: number }> {
  const { id } = await failedDownload(harness);
  harness.downloads.updateDownload(id, { status: "downloading", error: "" });
  return { id };
}

/** What a row can become on its own or elsewhere, and what undo then says. */
const SINCE = [
  ["failed", "has failed since"],
  ["completed", "has finished downloading since"],
  ["imported", "has been imported since"],
  ["deleted", "has been removed or replaced since"],
] as const;

describe("undo of a pause or resume", () => {
  const actions = [
    ["pause", "downloading"],
    ["resume", "paused"],
  ] as const;
  const cases = actions.flatMap(([action, from]) =>
    SINCE.map(([status, message]) => ({ action, from, status, message })),
  );

  test.each(cases)("leaves a row that is $status alone after a $action", async ({ action, from, status, message }) => {
    const harness = boot();
    const { id } = await runningDownload(harness);
    harness.downloads.updateDownload(id, { status: from });
    await postQueue(harness, `/queue/${String(id)}/${action}`);
    harness.downloads.updateDownload(id, { status });
    const commands: string[] = [];
    harness.client.onCommand = (pathname): void => {
      commands.push(pathname);
    };

    expect(offered(harness, ORIGINAL)).toBe(false);
    const flash = await undoLast(harness, ORIGINAL);

    expect(flash).toContain(`${ORIGINAL} ${message}, so nothing was changed.`);
    expect(harness.downloads.findDownload(id)?.status).toBe(status);
    expect(commands).toEqual([]);
    expect(events(harness, "undone")).toBe(0);
  });

  test.each(actions)("of a %s does not write over a failure during the call", async (action, from) => {
    const harness = boot();
    const { id } = await runningDownload(harness);
    harness.downloads.updateDownload(id, { status: from });
    await postQueue(harness, `/queue/${String(id)}/${action}`);
    harness.client.onCommand = (): void => {
      harness.downloads.updateDownload(id, { status: "failed" });
    };

    const flash = await undoLast(harness, ORIGINAL);

    expect(flash).toContain("has failed since");
    expect(harness.downloads.findDownload(id)?.status).toBe("failed");
    expect(events(harness, "undone")).toBe(0);
  });

  test("still works when the poller has moved a resumed row on", async () => {
    const harness = boot();
    const { id } = await runningDownload(harness);
    harness.downloads.updateDownload(id, { status: "paused" });
    await postQueue(harness, `/queue/${String(id)}/resume`);
    harness.downloads.updateDownload(id, { status: "grabbed" });

    expect(offered(harness, ORIGINAL)).toBe(true);
    await undoLast(harness, ORIGINAL);

    expect(harness.downloads.findDownload(id)?.status).toBe("paused");
  });

  test("of a pause is gone once the download is resumed by hand", async () => {
    const harness = boot();
    const { id } = await runningDownload(harness);
    await postQueue(harness, `/queue/${String(id)}/pause`);
    await postQueue(harness, `/queue/${String(id)}/resume`);
    const pause = listSnapshots()
      .filter((entry) => entry.kind === "download" && entry.title === ORIGINAL)
      .at(-2);

    const listed = listSnapshots(isOvertaken(harness.db)).map((entry) => entry.token);

    expect(listed).not.toContain(pause?.token);
    expect(offered(harness, ORIGINAL)).toBe(true);
  });
});

describe("undo of a retry that kept the torrent", () => {
  test.each(SINCE)("is not offered once the row is %s", async (status, message) => {
    const harness = boot();
    const id = queuedRetry(harness);
    await postQueue(harness, `/queue/${String(id)}/retry`);
    harness.downloads.updateDownload(id, { status });

    expect(offered(harness, "Unlinked.Release")).toBe(false);
    const flash = await undoLast(harness, "Unlinked.Release");

    expect(flash).toContain(`Unlinked.Release ${message}, so nothing was changed.`);
    expect(harness.downloads.findDownload(id)?.status).toBe(status);
    expect(events(harness, "undone")).toBe(0);
  });
});

describe("a queue button from a page that is out of date", () => {
  test("does not remove a download twice", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    await postQueue(harness, `/queue/${String(id)}/delete`);
    const snapshots = listSnapshots().length;

    for (const fields of [[], [["block", "true"]]] as const) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one press after the other
      const flash = await postQueue(harness, `/queue/${String(id)}/delete`, fields);
      expect(flash).toContain(`${ORIGINAL} is no longer in the queue.`);
      expect(flash).not.toContain('"label":"Undo"');
    }

    expect(events(harness, "removed")).toBe(1);
    expect(listSnapshots()).toHaveLength(snapshots);
    expect(createReleasesRepository(harness.db).isBlocklisted(ORIGINAL)).toBe(false);
    expect(harness.client.added).toHaveLength(1);
  });

  test("removes a download once when it is pressed twice at the same moment", async () => {
    const harness = boot();
    const { id } = await failedDownload(harness);
    const snapshots = listSnapshots().length;

    const flashes = await Promise.all([
      postQueue(harness, `/queue/${String(id)}/delete`),
      postQueue(harness, "/queue/bulk", [
        ["action", "remove"],
        ["ids", String(id)],
      ]),
      postQueue(harness, `/queue/${String(id)}/delete`),
    ]);

    expect(flashes.filter((flash) => flash.includes('"label":"Undo"')).length).toBeLessThan(2);
    expect(harness.downloads.findDownload(id)?.status).toBe("deleted");
    expect(events(harness, "removed")).toBe(1);
    expect(listSnapshots()).toHaveLength(snapshots + 1);
  });

  test.each(["completed", "imported"])("does not remove one that is %s", async (status) => {
    const harness = boot();
    const { id } = await failedDownload(harness);
    harness.downloads.updateDownload(id, { status });

    const flash = await postQueue(harness, `/queue/${String(id)}/delete`);

    expect(flash).toContain(`${ORIGINAL} was not removed: it is ${status} now.`);
    expect(harness.downloads.findDownload(id)?.status).toBe(status);
    expect(events(harness, "removed")).toBe(0);
  });

  test("does not remove one that finishes while the client is asked", async () => {
    const harness = boot();
    const { id } = await failedDownload(harness);
    harness.client.onList = (): void => {
      harness.downloads.updateDownload(id, { status: "completed" });
    };

    await postQueue(harness, `/queue/${String(id)}/delete`);

    expect(harness.downloads.findDownload(id)?.status).toBe("completed");
    expect(events(harness, "removed")).toBe(0);
  });

  test.each(["deleted", "downloading", "paused"])(
    "a bulk retry leaves one alone that became %s while the one before ran",
    async (status) => {
      const harness = boot();
      const [first, second] = [queuedRetry(harness), queuedRetry(harness)];
      harness.client.onList = (): void => {
        harness.downloads.updateDownload(second, { status });
      };

      const flash = await postQueue(harness, "/queue/bulk", [
        ["action", "retry"],
        ["ids", String(first)],
        ["ids", String(second)],
      ]);

      expect(flash).toContain("1 skipped (not eligible to find another release).");
      expect(harness.downloads.findDownload(second)).toMatchObject({
        status,
        error: "qBittorrent state: error",
      });
    },
  );

  test.each([
    ["retry", "downloading", "it is downloading now"],
    ["retry", "deleted", "it is no longer in the queue"],
    ["pause", "completed", "it is completed now"],
    ["pause", "deleted", "it is no longer in the queue"],
    ["resume", "imported", "it is imported now"],
    ["resume", "downloading", "it is downloading now"],
  ])("does not %s a download that is %s", async (action, status, cause) => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.downloads.updateDownload(id, { status });
    const commands: string[] = [];
    harness.client.onCommand = (pathname): void => {
      commands.push(pathname);
    };

    const flash = await postQueue(harness, `/queue/${String(id)}/${action}`);

    const outcome = { retry: "left as it was", pause: "not paused", resume: "not resumed" }[action] ?? "";
    expect(flash).toContain(`${ORIGINAL} was ${outcome}: ${cause}.`);
    expect(harness.downloads.findDownload(id)?.status).toBe(status);
    expect(commands).toEqual([]);
    expect(harness.client.added).toHaveLength(1);
  });
});

describe("what a failed hand-over says", () => {
  test("keeps unreachable for a login the client turns down", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client.locked = true;

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain("the download client could not be reached");
    expect(flash).toContain("/settings?section=download-clients");
  });

  test("asks to check the client's queue after an error answer", async () => {
    const harness = boot([release(REPLACEMENT, "b")]);
    const { id } = await failedDownload(harness);
    harness.client.broken.add(hashOf("b"));

    const flash = await postQueue(harness, `/queue/${String(id)}/retry`);

    expect(flash).toContain("Check the client's queue before trying again, so nothing is downloaded twice.");
    expect(flash).not.toContain("could not be reached");
    expect(flash).not.toContain("/settings?section=download-clients");
  });

  test("says so when an accepted torrent could not be matched", async () => {
    const harness = boot();
    const adapter = createQbittorrentAdapter({
      baseUrl: harness.client.url,
      username: "admin",
      password: "secret",
    });
    // With no name to look for, the lookup gives up at once.
    const cause: unknown = await adapter
      .add({ link: "http://only.test/1.torrent", category: "tv", savePath: null })
      .catch((error: unknown) => error);

    expect(handOverFailure("Title", new Error("Failed to send", { cause }))).toBe(
      `The download client accepted "Title", but Cevarr could not match it to a torrent. Check the client's queue before trying again, so nothing is downloaded twice.`,
    );
  });
});
