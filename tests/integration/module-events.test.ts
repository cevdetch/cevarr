/* eslint-disable import/max-dependencies -- integration test composes the publishing services */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
  type AppEvents,
  type PublishEvent,
} from "../../src/core";
import { connectModuleEvents, createEventBus } from "../../src/core/events";
import type {
  EventSubscription,
  ModuleContext,
  ModuleManifest,
  TvDeps,
} from "../../src/core/modules";
import { createMovieService } from "../../src/modules/movies/service";
import { createTvService } from "../../src/modules/tv/service";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type Published = {
  [Name in keyof AppEvents]: { readonly event: Name; readonly payload: AppEvents[Name] };
}[keyof AppEvents];

interface Harness {
  readonly deps: TvDeps;
  readonly published: Published[];
  readonly addItem: (module: "movies" | "tv") => number;
  readonly addDownload: (itemId: number, releaseTitle: string) => number;
  readonly source: (file: string) => string;
  readonly mediaPaths: () => string[];
}

function boot(publish?: PublishEvent): Harness {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-module-events-"));
  directories.push(directory);
  const database = createTestDatabase("cevarr-module-events-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const published: Published[] = [];
  const record: PublishEvent = (event, payload) => {
    published.push({ event, payload } as Published);
    publish?.(event, payload);
  };
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const releases = createReleasesRepository(db);
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    publish: record,
  });
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const deps = {
    db,
    logger,
    library,
    releases,
    downloads,
    downloadsService,
    importPipeline,
    settings,
    indexers: createIndexerRegistry(db, logger, settings),
    metadata: {} as never,
    grabDecision: testGrabDecision(db),
    publish: record,
  };
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://localhost:1",
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });

  function addItem(module: "movies" | "tv"): number {
    const root = library.addRootFolder(module, path.join(directory, module));
    return library.upsertItem({
      module,
      type: module === "movies" ? "movie" : "series",
      title: "Sample",
      sortTitle: "Sample",
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: module,
      monitor: true,
      rootFolderId: root.id,
      folderPath: "",
      status: "wanted",
    }).id;
  }

  function addDownload(itemId: number, releaseTitle: string): number {
    return downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle,
      clientId: releaseTitle,
      category: "",
      status: "completed",
      size: 0,
    }).id;
  }

  function source(file: string): string {
    const folder = path.join(directory, "downloads", path.parse(file).name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, file), file);
    return folder;
  }

  function mediaPaths(): string[] {
    return db
      .query<{ path: string }, []>("SELECT path FROM media_files ORDER BY path")
      .all()
      .map((row) => row.path);
  }

  return { deps, published, addItem, addDownload, source, mediaPaths };
}

function moduleWith(id: string, events: readonly EventSubscription[]): ModuleManifest {
  return {
    id,
    name: id,
    routes: () => ({}) as never,
    nav: [],
    jobs: [],
    events,
    settings: { definitions: [] },
  };
}

describe("module event subscriptions", () => {
  test("hands the payload and the module context to the handler", () => {
    const bus = createEventBus();
    const context = {} as ModuleContext;
    const received: unknown[] = [];
    connectModuleEvents({
      bus,
      context,
      modules: [
        moduleWith("subtitles", [
          {
            event: "media.deleted",
            handler: (payload, handlerContext): void => {
              received.push(payload, handlerContext);
            },
          },
        ]),
      ],
    });

    bus.publish("media.deleted", { itemId: 1, paths: ["/a.mkv"] });

    expect(received[0]).toEqual({ itemId: 1, paths: ["/a.mkv"] });
    expect(received[1]).toBe(context);
  });

  test("logs a failing subscriber and leaves the import intact", async () => {
    const lines: string[] = [];
    const bus = createEventBus();
    const context = {
      logger: createLogger({
        level: "error",
        sink: (line) => {
          lines.push(line);
        },
      }),
    } as unknown as ModuleContext;
    connectModuleEvents({
      bus,
      context,
      modules: [
        moduleWith("subtitles", [
          {
            event: "import.finished",
            handler: async (): Promise<void> => {
              throw new Error("subscriber broke");
            },
          },
        ]),
      ],
    });
    const harness = boot(bus.publish);
    const itemId = harness.addItem("movies");
    const downloadId = harness.addDownload(itemId, "Sample.2020.1080p.WEB-DL.x264-GRP");

    await harness.deps.importPipeline.importDownload(downloadId, {
      sourcePath: harness.source("Sample.2020.1080p.WEB-DL.x264-GRP.mkv"),
    });
    await Bun.sleep(0);

    expect(harness.deps.downloads.findDownload(downloadId)?.status).toBe("imported");
    const logged = lines.join("\n");
    expect(logged).toContain("event subscriber failed");
    expect(logged).toContain("import.finished");
    expect(logged).toContain("subtitles");
    expect(logged).toContain("subscriber broke");
  });
});

describe("published events", () => {
  test("import.finished lists the library file the import replaced", async () => {
    const harness = boot();
    const itemId = harness.addItem("movies");
    const releases = [
      "Sample.2020.720p.WEB-DL.x264-GRP.mkv",
      "Sample.2020.1080p.WEB-DL.x264-GRP.mp4",
    ];
    const before: string[][] = [];
    for (const file of releases) {
      const downloadId = harness.addDownload(itemId, path.parse(file).name);
      // eslint-disable-next-line eslint/no-await-in-loop -- the second import replaces the first
      await harness.deps.importPipeline.importDownload(downloadId, {
        sourcePath: harness.source(file),
      });
      before.push(harness.mediaPaths());
    }

    expect(harness.published.map((entry) => entry.event)).toEqual([
      "import.finished",
      "import.finished",
    ]);
    expect(harness.published[1]?.payload).toMatchObject({
      itemId,
      removedPaths: before[0],
    });
    const second = harness.published[1]?.payload as AppEvents["import.finished"];
    expect(second.mediaFileIds).toHaveLength(1);
  });

  test("import.finished says what was imported and where each video came from", async () => {
    const harness = boot();
    const itemId = harness.addItem("movies");
    const file = "Sample.2020.1080p.WEB-DL.x264-GRP.mkv";
    const sourcePath = harness.source(file);

    await harness.deps.importPipeline.importDownload(
      harness.addDownload(itemId, path.parse(file).name),
      {
        sourcePath,
      },
    );

    const payload = harness.published[0]?.payload as AppEvents["import.finished"];
    expect(payload.sourcePath).toBe(sourcePath);
    expect(payload.sources).toEqual([
      { mediaFileId: payload.mediaFileIds[0] ?? 0, path: path.join(sourcePath, file) },
    ]);
  });

  test("nothing is published when the import fails", async () => {
    const harness = boot();
    const itemId = harness.addItem("movies");
    const downloadId = harness.addDownload(itemId, "Sample.2020.1080p.WEB-DL.x264-GRP");

    const sourcePath = path.join(tmpdir(), "cevarr-module-events-missing");
    await expect(
      harness.deps.importPipeline.importDownload(downloadId, { sourcePath }),
    ).rejects.toThrow();
    expect(harness.published).toEqual([]);
  });

  test.each(["movies", "tv"] as const)(
    "media.deleted is published when a %s item is deleted with its files",
    async (module) => {
      const harness = boot();
      const itemId = harness.addItem(module);
      if (module === "tv") {
        harness.deps.library.upsertSeries(itemId, {
          itemId,
          network: "",
          firstAirDate: null,
          status: "",
          seasons: [],
        });
      }
      const name = module === "tv" ? "Sample.S01E01.1080p" : "Sample.2020.1080p";
      await harness.deps.importPipeline.importDownload(harness.addDownload(itemId, name), {
        sourcePath: harness.source(`${name}.mkv`),
      });
      const paths = harness.mediaPaths();
      expect(paths).toHaveLength(1);

      const deleted =
        module === "movies"
          ? await createMovieService(harness.deps).deleteMovie({ itemId, deleteFiles: true })
          : await createTvService(harness.deps).deleteSeries({ itemId, deleteFiles: true });

      expect(deleted).toBe(true);
      expect(harness.published.at(-1)).toEqual({
        event: "media.deleted",
        payload: { itemId, paths },
      });
    },
  );
});
