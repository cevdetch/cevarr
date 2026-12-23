import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
  type DownloadRepository,
  type ImportPipeline,
  type LibraryRepository,
} from "../../src/core";
import type { SeriesEpisodeInput } from "../../src/core/library/repository";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

interface Harness {
  readonly db: Database;
  readonly directory: string;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly pipeline: ImportPipeline;
  readonly clientId: number;
}

const databases: Database[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function boot(baseUrl = "http://localhost:1"): Harness {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-import-safety-"));
  directories.push(directory);
  const { db } = createTestDatabase("cevarr-import-safety-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [{ remote: "/downloads", local: path.join(directory, "downloads") }],
    enabled: true,
  });
  return {
    db,
    directory,
    library,
    downloads,
    pipeline: createImportPipeline({ db, downloads, library, settings }),
    clientId: client.id,
  };
}

function addItem(
  harness: Harness,
  input: {
    readonly module: "movies" | "tv";
    readonly title: string;
    readonly rootFolderId: number;
  },
): number {
  return harness.library.upsertItem({
    module: input.module,
    type: input.module === "movies" ? "movie" : "series",
    title: input.title,
    sortTitle: input.title,
    year: input.module === "movies" ? 2020 : null,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: input.title,
    monitor: true,
    rootFolderId: input.rootFolderId,
    folderPath: "",
    status: "wanted",
  }).id;
}

function addDownload(
  harness: Harness,
  releaseTitle: string,
  target: { readonly itemId: number; readonly episodeId?: number | undefined },
): number {
  const { itemId, episodeId = null } = target;
  return harness.downloads.createDownload({
    itemId,
    episodeId,
    indexerId: null,
    downloadClientId: harness.clientId,
    releaseTitle,
    clientId: `hash-${releaseTitle}`,
    category: "",
    status: "completed",
    size: 0,
  }).id;
}

function writeSource(
  harness: Harness,
  release: string,
  source: { readonly file: string; readonly content?: string },
): string {
  const { file, content = file } = source;
  const folder = path.join(harness.directory, "downloads", release);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, file), content);
  return folder;
}

function episodeInput(episodeNumber: number): SeriesEpisodeInput {
  return {
    episodeNumber,
    absoluteNumber: null,
    title: `Part ${String(episodeNumber)}`,
    airDate: null,
    overview: "",
    stillPath: "",
    monitored: true,
  };
}

function addShow(harness: Harness): { readonly itemId: number; readonly episodes: number[] } {
  const root = harness.library.addRootFolder("tv", path.join(harness.directory, "tv"));
  const itemId = addItem(harness, { module: "tv", title: "The Show", rootFolderId: root.id });
  harness.library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: null,
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: [episodeInput(1), episodeInput(2)],
      },
    ],
  });
  return { itemId, episodes: harness.library.findEpisodesBySeries(itemId).map((row) => row.id) };
}

function libraryPaths(harness: Harness): string[] {
  return harness.db
    .query<{ path: string }, []>("SELECT path FROM media_files ORDER BY path")
    .all()
    .map((row) => row.path);
}

async function pollWith(
  torrent: (harness: Harness) => Record<string, unknown>,
  arrange: (harness: Harness) => void,
): Promise<{ readonly harness: Harness; readonly status: string }> {
  let payload: Record<string, unknown> = {};
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        return new Response("", { headers: { "set-cookie": "SID=session; path=/" } });
      }
      if (pathname === "/api/v2/torrents/info") {
        return Response.json([payload]);
      }
      return new Response("");
    },
  });
  try {
    const harness = boot(`http://localhost:${String(server.port)}`);
    const root = harness.library.addRootFolder("movies", path.join(harness.directory, "movies"));
    const itemId = addItem(harness, { module: "movies", title: "Film", rootFolderId: root.id });
    const downloadId = addDownload(harness, "Film.2020.1080p.WEB-DL.x264-GRP", { itemId });
    arrange(harness);
    payload = {
      hash: "hash-Film.2020.1080p.WEB-DL.x264-GRP",
      state: "stalledUP",
      progress: 1,
      size: 1,
      save_path: "/downloads",
      ...torrent(harness),
    };
    const service = createDownloadService({
      db: harness.db,
      downloads: harness.downloads,
      library: harness.library,
      releases: createReleasesRepository(harness.db),
      settings: createSettingsService(harness.db, APP_SETTINGS),
      logger: createLogger({ level: "error", sink: discardLogLine }),
      importPipeline: harness.pipeline,
    });
    await service.poll();
    return { harness, status: harness.downloads.findDownload(downloadId)?.status ?? "" };
  } finally {
    await server.stop(true);
  }
}

describe("import keeps unrelated library files", () => {
  test("importing the next episode keeps the previous one", async () => {
    const harness = boot();
    const { itemId, episodes } = addShow(harness);
    for (const [index, episodeId] of episodes.entries()) {
      const name = `The.Show.S01E0${String(index + 1)}.1080p.WEB-DL.x264-GRP`;
      // eslint-disable-next-line eslint/no-await-in-loop -- the order of the imports matters
      await harness.pipeline.importDownload(addDownload(harness, name, { itemId, episodeId }), {
        sourcePath: writeSource(harness, name, { file: `${name}.mkv` }),
      });
    }

    const files = libraryPaths(harness);
    expect(files.length).toBe(2);
    expect(files.every((file) => existsSync(file))).toBe(true);
  });

  test("a second release of the same episode replaces only that episode", async () => {
    const harness = boot();
    const { itemId, episodes } = addShow(harness);
    const releases = [
      ["The.Show.S01E01.720p.WEB-DL.x264-GRP", episodes[0], "old"],
      ["The.Show.S01E02.720p.WEB-DL.x264-GRP", episodes[1], "other"],
      ["The.Show.S01E01.1080p.WEB-DL.x264-GRP", episodes[0], "new"],
    ] as const;
    for (const [name, episodeId, content] of releases) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the order of the imports matters
      await harness.pipeline.importDownload(addDownload(harness, name, { itemId, episodeId }), {
        sourcePath: writeSource(harness, name, { file: `${name}.mkv`, content }),
      });
    }

    expect(libraryPaths(harness).map((file) => readFileSync(file, "utf8"))).toEqual([
      "new",
      "other",
    ]);
  });

  test("a movie upgrade that renders the same path keeps the new file", async () => {
    const harness = boot();
    const root = harness.library.addRootFolder("movies", path.join(harness.directory, "movies"));
    const itemId = addItem(harness, { module: "movies", title: "Film", rootFolderId: root.id });
    for (const group of ["OLD", "NEW"]) {
      const name = `Film.2020.1080p.WEB-DL.x264-${group}`;
      // eslint-disable-next-line eslint/no-await-in-loop -- the order of the imports matters
      await harness.pipeline.importDownload(addDownload(harness, name, { itemId }), {
        sourcePath: writeSource(harness, name, { file: `${name}.mkv`, content: group }),
      });
    }

    const files = libraryPaths(harness);
    expect(files.length).toBe(1);
    expect(readFileSync(files[0] ?? "", "utf8")).toBe("NEW");
  });
});

describe("import placement", () => {
  test("uses the root folder chosen for the item", async () => {
    const harness = boot();
    harness.library.addRootFolder("movies", path.join(harness.directory, "a"));
    const chosen = harness.library.addRootFolder("movies", path.join(harness.directory, "b"));
    const itemId = addItem(harness, { module: "movies", title: "Film", rootFolderId: chosen.id });
    const name = "Film.2020.1080p.WEB-DL.x264-GRP";
    await harness.pipeline.importDownload(addDownload(harness, name, { itemId }), {
      sourcePath: writeSource(harness, name, { file: `${name}.mkv` }),
    });

    expect(libraryPaths(harness)[0]).toStartWith(`${chosen.path}/`);
  });

  test.each(["Extraction", "Behind Enemy Lines", "Trailer Park Boys"])(
    "imports %s although its title resembles an extra",
    async (title) => {
      const harness = boot();
      const root = harness.library.addRootFolder("movies", path.join(harness.directory, "movies"));
      const itemId = addItem(harness, { module: "movies", title, rootFolderId: root.id });
      const name = `${title.replaceAll(" ", ".")}.2020.1080p.WEB-DL.x264-GRP`;
      const folder = writeSource(harness, name, { file: `${name}.mkv` });
      writeSource(harness, name, { file: `${name}-sample.mkv` });
      await harness.pipeline.importDownload(addDownload(harness, name, { itemId }), {
        sourcePath: folder,
      });

      expect(libraryPaths(harness).length).toBe(1);
      expect(readFileSync(libraryPaths(harness)[0] ?? "", "utf8")).toBe(`${name}.mkv`);
    },
  );

  test("a slash in the title does not create a nested folder", async () => {
    const harness = boot();
    const root = harness.library.addRootFolder("movies", path.join(harness.directory, "movies"));
    const itemId = addItem(harness, { module: "movies", title: "Face/Off", rootFolderId: root.id });
    const name = "Face.Off.2020.1080p.WEB-DL.x264-GRP";
    await harness.pipeline.importDownload(addDownload(harness, name, { itemId }), {
      sourcePath: writeSource(harness, name, { file: `${name}.mkv` }),
    });

    expect(path.dirname(libraryPaths(harness)[0] ?? "")).toBe(
      path.join(root.path, "Face-Off (2020)"),
    );
  });
});

describe("automatic import source", () => {
  test("never takes a sibling folder that shares words with the release", async () => {
    const wanted = "Film.2020.1080p.WEB-DL.x264-GRP";
    const sibling = "Another.Film.2020.1080p.WEB-DL.x264-GRP";
    const { harness } = await pollWith(
      () => ({ name: wanted, content_path: `/downloads/${wanted}` }),
      (target) => {
        writeSource(target, sibling, { file: "sibling.mkv", content: "sibling" });
        writeSource(target, wanted, { file: "wanted.mkv", content: "wanted" });
      },
    );

    expect(readFileSync(libraryPaths(harness)[0] ?? "", "utf8")).toBe("wanted");
    expect(existsSync(path.join(harness.directory, "downloads", sibling, "sibling.mkv"))).toBe(
      true,
    );
  });

  test("leaves a torrent without its own folder for manual import", async () => {
    const { harness, status } = await pollWith(
      () => ({ name: "Film.2020.1080p.WEB-DL.x264-GRP", content_path: "/downloads" }),
      (target) => {
        writeSource(target, "Unrelated", { file: "unrelated.mkv" });
      },
    );

    expect(status).toBe("completed");
    expect(libraryPaths(harness)).toEqual([]);
    expect(existsSync(path.join(harness.directory, "downloads/Unrelated/unrelated.mkv"))).toBe(
      true,
    );
  });
});
