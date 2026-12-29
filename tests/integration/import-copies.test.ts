import { afterEach, describe, expect, test } from "bun:test";
import nodeFs from "node:fs";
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
} from "../../src/core";
import type { DownloadRepository, ImportPipeline, LibraryRepository, SettingsService } from "../../src/core";
import type { ImportFs } from "../../src/core/import/executor";
import { historyDetails } from "../../src/ui/history-details";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const RELEASE = "Film.2020.1080p.WEB-DL.x264-GRP";
const LEFTOVER = ".cevarr-tmp-0b0e7c0e-6f0f-4a53-9d0e-2f1d3c4b5a69";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

interface Harness extends TestDatabase {
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly settings: SettingsService;
  readonly pipeline: ImportPipeline;
  readonly logs: string[];
  readonly root: string;
  readonly itemId: number;
  readonly downloadId: number;
  readonly source: string;
  readonly libraryFiles: () => string[];
}

/** Links fail as they do between two mounts, and `copying` runs in the middle of a copy. */
function separateMounts(copying: () => Promise<void> | void): ImportFs {
  return {
    stat: nodeFs.statSync,
    copyFile: async (from, to): Promise<void> => {
      nodeFs.writeFileSync(to, "half");
      await copying();
      nodeFs.copyFileSync(from, to);
    },
    link: (): never => {
      throw new Error("EXDEV: cross-device link not permitted");
    },
    rename: nodeFs.renameSync,
    unlink: nodeFs.unlinkSync,
    rm: nodeFs.rmSync,
    mkdir: (directory, options): void => {
      nodeFs.mkdirSync(directory, options);
    },
  };
}

function boot(fs?: ImportFs, baseUrl = "http://localhost:1"): Harness {
  const database = createTestDatabase("cevarr-import-copies-");
  cleanups.push(database.close);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const logs: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => {
      logs.push(line);
    },
  });
  const root = path.join(directory, "media", "movies");
  const source = path.join(root, RELEASE);
  nodeFs.mkdirSync(source, { recursive: true });
  nodeFs.writeFileSync(path.join(source, `${RELEASE}.mkv`), "film");

  const { id: rootFolderId } = library.addRootFolder("movies", root);
  const { id: itemId } = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "Film",
    sortTitle: "Film",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId,
    folderPath: "",
  });
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [{ remote: "/downloads", local: path.join(directory, "media") }],
    enabled: true,
  });
  const { id: downloadId } = downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: RELEASE,
    clientId: "hash-film",
    category: "movies",
    status: "completed",
    size: 0,
  });
  return {
    ...database,
    library,
    downloads,
    settings,
    logs,
    root,
    itemId,
    downloadId,
    source,
    pipeline: createImportPipeline({
      db,
      downloads,
      library,
      settings,
      logger,
      ...(fs === undefined ? {} : { fs }),
    }),
    libraryFiles: () =>
      nodeFs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.parentPath !== source)
        .map((entry) => entry.name),
  };
}

function importEvents(harness: Harness): { eventType: string; data: Record<string, unknown> }[] {
  return harness.db
    .query<{ data: string }, []>("SELECT data FROM history WHERE event_type = 'import'")
    .all()
    .map((row) => ({
      eventType: "import",
      data: JSON.parse(row.data) as Record<string, unknown>,
    }));
}

/** Polls once against a qBittorrent that reports the film as complete. */
async function poll(contentPath: string, arrange: (harness: Harness) => ImportPipeline): Promise<Harness> {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v2/auth/login") {
        return new Response("", { headers: { "set-cookie": "SID=session; path=/" } });
      }
      return pathname === "/api/v2/torrents/info"
        ? Response.json([
            {
              hash: "hash-film",
              name: RELEASE,
              state: "stalledUP",
              progress: 1,
              size: 1,
              save_path: "/downloads/movies",
              content_path: contentPath,
            },
          ])
        : new Response("");
    },
  });
  try {
    const harness = boot(undefined, `http://localhost:${String(server.port)}`);
    await createDownloadService({
      db: harness.db,
      downloads: harness.downloads,
      library: harness.library,
      releases: createReleasesRepository(harness.db),
      settings: harness.settings,
      logger: createLogger({
        level: "error",
        sink: (line) => {
          harness.logs.push(line);
        },
      }),
      importPipeline: arrange(harness),
    }).poll();
    return harness;
  } finally {
    await server.stop(true);
  }
}

describe("a copy in place of a hardlink", () => {
  test("is logged with its reason and shown in history", async () => {
    const harness = boot(separateMounts(async () => Bun.sleep(0)));

    await harness.pipeline.importDownload(harness.downloadId, { sourcePath: harness.source });

    const [event] = importEvents(harness);
    expect(event?.data).toMatchObject({ mode: "copy", requestedMode: "hardlink" });
    expect(historyDetails(event ?? { eventType: "", data: {} }, "Film")).toContain("copied");
    expect(harness.logs.join("\n")).toContain("import copied instead of hardlinking");
    expect(harness.logs.join("\n")).toContain("EXDEV");
  });

  test("is not mentioned for a hardlink or a chosen copy", async () => {
    for (const mode of ["hardlink", "copy"] as const) {
      const harness = boot();
      // eslint-disable-next-line eslint/no-await-in-loop -- one database at a time
      await harness.pipeline.importDownload(harness.downloadId, {
        sourcePath: harness.source,
        mode,
      });
      const [event] = importEvents(harness);
      expect(event?.data.mode).toBe(mode);
      expect(historyDetails(event ?? { eventType: "", data: {} }, "Film")).not.toContain("copied");
      expect(harness.logs).toEqual([]);
    }
  });
});

describe("during a copy", () => {
  test("a removed download is not imported and leaves nothing", async () => {
    const harness = boot(
      separateMounts(() => {
        harness.downloads.updateDownload(harness.downloadId, { status: "deleted" });
      }),
    );

    await expect(harness.pipeline.importDownload(harness.downloadId, { sourcePath: harness.source })).rejects.toThrow(
      "removed during its import",
    );

    expect(harness.libraryFiles()).toEqual([]);
    expect(importEvents(harness)).toEqual([]);
  });

  test("an item moved to another library is not imported to its old place", async () => {
    const harness = boot(
      separateMounts(() => {
        harness.db.run("UPDATE items SET module = 'anime' WHERE id = ?", [harness.itemId]);
      }),
    );

    await expect(harness.pipeline.importDownload(harness.downloadId, { sourcePath: harness.source })).rejects.toThrow(
      "was moved to another library during the import",
    );

    expect(harness.libraryFiles()).toEqual([]);
  });

  test("the same download cannot be imported a second time", async () => {
    const harness = boot(separateMounts(async () => Bun.sleep(5)));
    const start = async (): Promise<unknown> =>
      harness.pipeline.importDownload(harness.downloadId, { sourcePath: harness.source });

    const first = start();
    await expect(start()).rejects.toThrow("already being imported");
    await first;

    expect(harness.libraryFiles()).toHaveLength(1);
  });

  test("a release grabbed meanwhile does not count as missing", async () => {
    let grabbed = 0;
    const harness = await poll(`/downloads/movies/${RELEASE}`, (target) => ({
      ...target.pipeline,
      importDownload: async (id, options): ReturnType<ImportPipeline["importDownload"]> => {
        const result = await target.pipeline.importDownload(id, options);
        grabbed = target.downloads.createDownload({
          itemId: target.itemId,
          episodeId: null,
          indexerId: null,
          downloadClientId: target.downloads.listDownloadClients()[0]?.id ?? 0,
          releaseTitle: "Grabbed meanwhile",
          clientId: "hash-new",
          category: "movies",
          status: "grabbed",
          size: 0,
        }).id;
        target.db
          .query("UPDATE downloads SET grabbed_at = ? WHERE id = ?")
          .run(new Date(Date.now() - 300_000).toISOString(), grabbed);
        return result;
      },
    }));

    expect(harness.downloads.findDownload(harness.downloadId)?.status).toBe("imported");
    expect(harness.downloads.findDownload(grabbed)?.status).toBe("grabbed");
  });
});

describe("unfinished files", () => {
  test("are removed from the root folders and nothing else is", async () => {
    const harness = boot();
    const folder = path.join(harness.root, "Film (2020)");
    nodeFs.mkdirSync(folder);
    const kept = ["Film.mkv", LEFTOVER, "Film.mkv.cevarr-tmp-notes"];
    for (const name of [...kept, `Film.mkv${LEFTOVER}`]) {
      nodeFs.writeFileSync(path.join(folder, name), "content");
    }

    const removed = await harness.pipeline.removeLeftovers();

    expect(removed).toEqual([path.join(folder, `Film.mkv${LEFTOVER}`)]);
    expect(harness.libraryFiles().toSorted()).toEqual(kept.toSorted());
  });

  test("are left alone while an import writes them", async () => {
    const harness = boot(separateMounts(async () => Bun.sleep(20)));

    const running = harness.pipeline.importDownload(harness.downloadId, {
      sourcePath: harness.source,
    });

    expect(await harness.pipeline.removeLeftovers()).toEqual([]);
    await running;
    expect(harness.libraryFiles()).toHaveLength(1);
  });
});

test("removing the torrent keeps a release that is already the library file", async () => {
  let libraryFile = "";
  const harness = await poll("/downloads/movies/Film (2020)", (target) => {
    target.settings.set("imports.removeTorrentAfterImport", "true");
    target.settings.set("imports.template", "{{title}} ({{year}})/{{title}}.{{ext}}");
    const folder = path.join(target.root, "Film (2020)");
    nodeFs.mkdirSync(folder);
    libraryFile = path.join(folder, "Film.mkv");
    nodeFs.writeFileSync(libraryFile, "film");
    return target.pipeline;
  });

  expect(harness.downloads.findDownload(harness.downloadId)?.status).toBe("imported");
  expect(harness.db.query("SELECT path FROM media_files").all()).toEqual([{ path: libraryFile }]);
  expect(nodeFs.readFileSync(libraryFile, "utf8")).toBe("film");
});
