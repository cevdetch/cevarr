/* eslint-disable import/max-dependencies -- the imports run over the real services */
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
} from "../../src/core";
import { fillFileQualities } from "../../src/core/import/file-qualities";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { defaultProfileFor } from "../../src/core/releases/quality";
import { historyDetails } from "../../src/ui/history-details";
import { importPages } from "../../src/ui/item-pages";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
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

interface Finished {
  readonly id: number;
  readonly folder: string;
}

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
function boot() {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-keeps-better-"));
  directories.push(directory);
  const database = createTestDatabase("cevarr-keeps-better-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://localhost:1",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const pipeline = createImportPipeline({ db, downloads, library, settings });
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
    importPipeline: pipeline,
  });
  const app = importPages(
    {
      db,
      logger,
      settings,
      library,
      releases,
      downloads,
      downloadsService,
      grabDecision: testGrabDecision(db),
      indexers: createIndexerRegistry(db, logger, settings),
    },
    "movies",
  );

  function add(module: "movies" | "tv", title: string): number {
    const root = library.addRootFolder(module, path.join(directory, module));
    return library.upsertItem({
      module,
      type: module === "movies" ? "movie" : "series",
      title,
      sortTitle: title,
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: title,
      monitor: true,
      rootFolderId: root.id,
      folderPath: "",
    }).id;
  }

  /** A finished download with its files, each holding its own name. */
  function finished(
    itemId: number,
    releaseTitle: string,
    options: { readonly files?: readonly string[]; readonly replaceBetter?: boolean } = {},
  ): Finished {
    const { files = [`${releaseTitle}.mkv`], replaceBetter = false } = options;
    const folder = path.join(directory, "downloads", releaseTitle);
    mkdirSync(folder, { recursive: true });
    for (const file of files) {
      writeFileSync(path.join(folder, file), file);
    }
    const { id } = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle,
      clientId: `hash-${releaseTitle}`,
      category: "",
      status: "completed",
      size: 0,
      savePath: folder,
      replaceBetter,
    });
    return { id, folder };
  }

  const onDisk = (): string[] =>
    db
      .query<{ path: string }, []>("SELECT path FROM media_files ORDER BY path")
      .all()
      .map((row) => readFileSync(row.path, "utf8"));

  const history = (type: string): Record<string, unknown>[] =>
    downloads.listHistory({ eventType: type }).map((row) => row.data);

  async function post(itemId: number, fields: Record<string, string>): Promise<Response> {
    return app.handle(
      new Request(`http://localhost/movies/${String(itemId)}/import`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }),
    );
  }

  return {
    db,
    library,
    releases,
    downloads,
    downloadsService,
    add,
    finished,
    onDisk,
    history,
    post,
  };
}

const GOOD = "Film.2020.1080p.BluRay.x264-GRP";
const WORSE = "Film.2020.1080p.WEB-DL.x264-GRP";

async function filmWithGoodFile(): Promise<{
  app: ReturnType<typeof boot>;
  itemId: number;
}> {
  const app = boot();
  const itemId = app.add("movies", "Film");
  const good = app.finished(itemId, GOOD);
  await app.downloadsService.importDownload(good.id, { sourcePath: good.folder });
  return { app, itemId };
}

describe("an import does not replace a better file with a worse one", () => {
  test("refuses it, keeps both files and records the block once", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const worse = app.finished(itemId, WORSE);

    for (const attempt of [1, 2]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the second follows the first
      await expect(
        app.downloadsService.importDownload(worse.id, { sourcePath: worse.folder }),
        `attempt ${String(attempt)}`,
      ).rejects.toThrow("What is on disk is better");
    }

    expect(app.onDisk()).toEqual([`${GOOD}.mkv`]);
    expect(existsSync(path.join(worse.folder, `${WORSE}.mkv`))).toBe(true);
    expect(app.history("blocked")).toHaveLength(1);
  });

  test("imports an equal or a better one as before", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const better = app.finished(itemId, "Film.2020.2160p.BluRay.x265-GRP");

    await app.downloadsService.importDownload(better.id, { sourcePath: better.folder });

    expect(app.onDisk()).toEqual(["Film.2020.2160p.BluRay.x265-GRP.mkv"]);
  });

  test("imports a worse one that was chosen when it was grabbed", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const chosen = app.finished(itemId, WORSE, { replaceBetter: true });

    await app.downloadsService.importDownload(chosen.id, { sourcePath: chosen.folder });

    expect(app.onDisk()).toEqual([`${WORSE}.mkv`]);
  });

  test("keeps the choice through a retry of the same release", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const chosen = app.finished(itemId, WORSE, { replaceBetter: true });
    await app.downloadsService.retryDownload(chosen.id);

    await app.downloadsService.importDownload(chosen.id, { sourcePath: chosen.folder });

    expect(app.onDisk()).toEqual([`${WORSE}.mkv`]);
  });

  test("imports a lower quality in a language that stands higher", async () => {
    const app = boot();
    const itemId = app.add("movies", "Film");
    const profile = app.releases.createQualityProfile({
      ...defaultProfileFor("movies"),
      name: "Turkish first",
      languages: ["tr", "de"],
    });
    app.releases.setItemQualityProfile(itemId, profile.id);
    const german = app.finished(itemId, "Film.2020.German.1080p.BluRay.x264-GRP");
    const turkish = app.finished(itemId, "Film.2020.Turkish.1080p.WEB-DL.x264-GRP");

    await app.downloadsService.importDownload(german.id, { sourcePath: german.folder });
    await app.downloadsService.importDownload(turkish.id, { sourcePath: turkish.folder });

    expect(app.onDisk()).toEqual(["Film.2020.Turkish.1080p.WEB-DL.x264-GRP.mkv"]);
  });

  test("leaves the worse files of a pack out and imports the others", async () => {
    const app = boot();
    const itemId = app.add("tv", "The Show");
    app.library.upsertSeries(itemId, {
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
          episodes: [1, 2].map((episodeNumber) => ({
            episodeNumber,
            absoluteNumber: null,
            title: "",
            airDate: null,
            overview: "",
            stillPath: "",
            monitored: true,
          })),
        },
      ],
    });
    const first = app.finished(itemId, "The.Show.S01E01.1080p.BluRay.x264-GRP");
    await app.downloadsService.importDownload(first.id, { sourcePath: first.folder });
    const files = ["The.Show.S01E01.720p.WEB-DL.mkv", "The.Show.S01E02.720p.WEB-DL.mkv"];
    const pack = app.finished(itemId, "The.Show.S01.720p.WEB-DL.x264-GRP", { files });

    const result = await app.downloadsService.importDownload(pack.id, { sourcePath: pack.folder });

    expect(result.leftOut).toBe(1);
    expect(app.onDisk()).toEqual(["The.Show.S01E01.1080p.BluRay.x264-GRP.mkv", files[1] ?? ""]);
    expect(existsSync(path.join(pack.folder, files[0] ?? ""))).toBe(true);
    const imported = app.history("import").find((data) => data.leftOutCount !== undefined);
    expect(imported?.leftOutCount).toBe(1);
    expect(historyDetails({ eventType: "import", data: imported ?? {} }, "The Show")).toContain(
      `left out as worse than on disk: 1, still in ${pack.folder}`,
    );
  });

  test("blocks one whose quality cannot be read, and says so", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const camera = app.finished(itemId, "Film.2020.x264-GRP");

    await expect(app.downloadsService.importDownload(camera.id, { sourcePath: camera.folder })).rejects.toThrow(
      "The quality of this download could not be read, so nothing was replaced",
    );

    expect(app.onDisk()).toEqual([`${GOOD}.mkv`]);
    expect(app.history("blocked")).toHaveLength(1);
  });

  test("imports it when the box is ticked", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const camera = app.finished(itemId, "Film.2020.x264-GRP");
    const fields = { downloadId: String(camera.id), sourcePath: camera.folder };

    const asked = await app.post(itemId, fields);
    expect(await asked.text()).toContain("could not be read");

    const ticked = await app.post(itemId, { ...fields, asked: "1", replaceBetter: "on" });
    expect(ticked.status).toBe(303);
    expect(app.onDisk()).toEqual(["Film.2020.x264-GRP.mkv"]);
  });
});

function storedFile(app: ReturnType<typeof boot>): unknown {
  return app.db.query("SELECT quality, relative_path AS relativePath FROM media_files").get();
}

describe("the quality of an imported file", () => {
  test("comes from the release when the file does not say it", async () => {
    const app = boot();
    const { id, folder } = app.finished(app.add("movies", "Film"), GOOD, { files: ["film.mkv"] });

    await app.downloadsService.importDownload(id, { sourcePath: folder });

    expect(storedFile(app)).toEqual({
      quality: "1080p BluRay",
      relativePath: "Film (2020)/Film (2020) - 1080p BluRay.mkv",
    });
  });

  test("is filled in for a file stored without one, which keeps its name", async () => {
    const { app } = await filmWithGoodFile();
    const relativePath = "Film (2020)/Film (2020) - unknown.mkv";
    app.db.run("UPDATE media_files SET quality = NULL, relative_path = ?", [relativePath]);

    expect(fillFileQualities(app.db)).toBe(1);
    expect(storedFile(app)).toEqual({ quality: "1080p BluRay", relativePath });
    expect(fillFileQualities(app.db)).toBe(0);
  });

  test("stays open for music and for a file without a release", async () => {
    const { app } = await filmWithGoodFile();
    app.db.run("UPDATE media_files SET quality = NULL, source_download_id = NULL");
    expect(fillFileQualities(app.db)).toBe(0);

    app.db.run("UPDATE media_files SET source_download_id = (SELECT id FROM downloads)");
    app.db.run("UPDATE items SET module = 'music'");
    expect(fillFileQualities(app.db)).toBe(0);
  });

  test("without a source still loses to a known one", async () => {
    const app = boot();
    const itemId = app.add("movies", "Film");
    const held = app.finished(itemId, "Film.2020.720p.BluRay.x264-GRP");
    await app.downloadsService.importDownload(held.id, { sourcePath: held.folder });
    const open = app.finished(itemId, "Film.2020.1080p.x264-GRP");

    await expect(app.downloadsService.importDownload(open.id, { sourcePath: open.folder })).rejects.toThrow(
      "The quality of this download could not be read",
    );
  });
});

describe("import by hand of a worse file", () => {
  test("asks for a tick before it replaces the better file", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const worse = app.finished(itemId, WORSE);
    const fields = { downloadId: String(worse.id), sourcePath: worse.folder };

    const asked = await app.post(itemId, fields);
    const page = await asked.text();

    expect(asked.status).toBe(200);
    expect(page).toContain("What is on disk is better");
    expect(page).toContain("Replace the better file");
    expect(page).toMatch(/name="replaceBetter" type="checkbox" required/u);
    expect(app.onDisk()).toEqual([`${GOOD}.mkv`]);

    // The server checks again: the confirmation without the tick imports nothing.
    const unticked = await app.post(itemId, { ...fields, asked: "1" });
    expect(await unticked.text()).toContain("Import failed: What is on disk is better");
    expect(app.onDisk()).toEqual([`${GOOD}.mkv`]);

    const ticked = await app.post(itemId, { ...fields, asked: "1", replaceBetter: "on" });
    expect(ticked.status).toBe(303);
    expect(app.onDisk()).toEqual([`${WORSE}.mkv`]);
  });

  test("escapes the path it carries back", async () => {
    const { app, itemId } = await filmWithGoodFile();
    const worse = app.finished(itemId, `${WORSE}"><b>`, { files: [`${WORSE}.mkv`] });

    const response = await app.post(itemId, {
      downloadId: String(worse.id),
      sourcePath: worse.folder,
    });

    expect(await response.text()).not.toContain('"><b>');
  });
});
