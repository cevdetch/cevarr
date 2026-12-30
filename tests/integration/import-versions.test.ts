/* eslint-disable import/max-dependencies -- the imports run over the real services */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createImportPipeline,
  createLibraryRepository,
  createMediaFilesRepository,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { ImportFs } from "../../src/core";
import { createVersionsRepository } from "../../src/core/library/versions";
import { defaultProfileFor } from "../../src/core/releases/quality";
import { removeRows, restoreRows } from "../../src/core/removed-rows";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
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

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
function boot(module: "movies" | "tv") {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-versions-"));
  directories.push(directory);
  const database = createTestDatabase("cevarr-versions-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const releases = createReleasesRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const versions = createVersionsRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  /** Runs once the file of an import has its temporary name. */
  const staged = { after: (): void => undefined };
  const fs: ImportFs = {
    stat: (file) => statSync(file),
    copyFile: async (source, destination) => {
      await copyFile(source, destination);
    },
    link: (source, destination) => {
      linkSync(source, destination);
      staged.after();
    },
    rename: renameSync,
    unlink: unlinkSync,
    rm: rmSync,
    mkdir: (folder, options) => {
      mkdirSync(folder, options);
    },
  };
  const pipeline = createImportPipeline({ db, downloads, library, settings, fs });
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
  const root = library.addRootFolder(module, path.join(directory, "library"));
  const { id: itemId } = library.upsertItem({
    module,
    type: module === "movies" ? "movie" : "series",
    title: "Film",
    sortTitle: "Film",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: root.id,
    folderPath: "",
  });

  /** A finished download, whose file holds its own name. */
  function finished(releaseTitle: string, versionId: number | null = null): { id: number; folder: string } {
    const folder = path.join(directory, "downloads", releaseTitle);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, `${releaseTitle}.mkv`), releaseTitle);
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
      versionId,
    });
    return { id, folder };
  }

  async function take(releaseTitle: string, versionId: number | null = null): Promise<void> {
    const { id, folder } = finished(releaseTitle, versionId);
    await pipeline.importDownload(id, { sourcePath: folder });
  }

  /** Each library file by name, with the release it holds. */
  const onDisk = (): Record<string, string> =>
    Object.fromEntries(
      mediaFiles
        .findMediaFilesByItem(itemId)
        .map((file) => [path.basename(file.path), readFileSync(file.path, "utf8")]),
    );

  return { db, library, releases, versions, mediaFiles, pipeline, itemId, staged, finished, take, onDisk };
}

const FULL_HD = "Film.2020.1080p.BluRay.x264-GRP";
const FULL_HD_WEB = "Film.2020.1080p.WEB-DL.x264-GRP";
const UHD = "Film.2020.2160p.WEB-DL.x265-GRP";

describe("the versions of a title", () => {
  test("lie beside each other, each replaced only by its own", async () => {
    const app = boot("movies");
    const uhd = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });

    await app.take(FULL_HD);
    await app.take(UHD, uhd.id);
    expect(app.onDisk()).toEqual({
      "Film (2020) - 1080p BluRay.mkv": FULL_HD,
      "Film (2020) - 2160p WEB-DL - 4K.mkv": UHD,
    });

    const better = "Film.2020.2160p.BluRay.x265-GRP";
    await app.take(better, uhd.id);
    expect(app.onDisk()).toEqual({
      "Film (2020) - 1080p BluRay.mkv": FULL_HD,
      "Film (2020) - 2160p BluRay - 4K.mkv": better,
    });
  });

  test("keep apart files of the same quality, also when a name repeats one", async () => {
    const app = boot("movies");
    const cut = app.versions.add({ itemId: app.itemId, name: "Director's Cut", qualityProfileId: null });
    const directors = "Film.2020.Directors.Cut.1080p.BluRay.x264-GRP";

    await app.take(directors, cut.id);
    await app.take(FULL_HD);

    expect(app.onDisk()).toEqual({
      "Film (2020) - 1080p BluRay - Director's Cut.mkv": directors,
      "Film (2020) - 1080p BluRay.mkv": FULL_HD,
    });
  });

  test("move aside for a file of another version under the same path", async () => {
    const app = boot("movies");
    const cut = app.versions.add({ itemId: app.itemId, name: "Cut", qualityProfileId: null });
    await app.take(FULL_HD);
    app.db.run("UPDATE media_files SET version_id = ?", [cut.id]);
    const other = "Film.2020.1080p.BluRay.x264-OTHER";

    await app.take(other);

    expect(app.onDisk()).toEqual({
      "Film (2020) - 1080p BluRay.mkv": FULL_HD,
      "Film (2020) - 1080p BluRay (2).mkv": other,
    });
  });

  test("are judged by their own file and profile", async () => {
    const app = boot("movies");
    const webFirst = app.releases.createQualityProfile({
      ...defaultProfileFor("movies"),
      name: "WEB first",
      qualities: [
        { resolution: "1080p", source: "WEB-DL" },
        { resolution: "1080p", source: "BluRay" },
      ],
      cutoff: 0,
    });
    const web = app.versions.add({ itemId: app.itemId, name: "Web", qualityProfileId: webFirst.id });
    await app.take(FULL_HD);
    await app.take("Film.2020.1080p.BluRay.x264-WEBV", web.id);

    // Worse for the title's own version, better for this one.
    await expect(app.take(FULL_HD_WEB)).rejects.toThrow("What is on disk is better");
    await app.take("Film.2020.1080p.WEB-DL.x264-WEBV", web.id);

    expect(app.onDisk()).toEqual({
      "Film (2020) - 1080p BluRay.mkv": FULL_HD,
      "Film (2020) - 1080p WEB-DL - Web.mkv": "Film.2020.1080p.WEB-DL.x264-WEBV",
    });
  });

  test("hold their own copy of an episode", async () => {
    const app = boot("tv");
    app.db.run("INSERT INTO series (item_id) VALUES (?)", [app.itemId]);
    app.db.run("INSERT INTO seasons (id, series_id, season_number) VALUES (1, ?, 1)", [app.itemId]);
    app.db.run(
      "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date) VALUES (?, 1, 1, 'One', '2020-01-01')",
      [app.itemId],
    );
    const uhd = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });

    await app.take("Film.S01E01.1080p.WEB-DL.x264-GRP");
    await app.take("Film.S01E01.2160p.WEB-DL.x265-GRP", uhd.id);

    const files = app.mediaFiles.findMediaFilesByItem(app.itemId);
    expect(new Set(files.map((file) => file.versionId))).toEqual(new Set([uhd.id, null]));
    expect(files.filter((file) => path.basename(file.path).endsWith(" - 4K.mkv"))).toHaveLength(1);
  });

  test("leave with their title and come back with it", async () => {
    const app = boot("movies");
    const uhd = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });
    await app.take(UHD, uhd.id);

    const removed = removeRows(app.db, "items", app.itemId);
    expect(app.versions.byId(uhd.id)).toBeNull();
    if (removed === null) {
      throw new Error("the title was not there");
    }
    restoreRows(app.db, removed);

    expect(app.versions.byId(uhd.id)).toEqual(uhd);
    expect(app.mediaFiles.findMediaFilesByItem(app.itemId).map((file) => file.versionId)).toEqual([uhd.id]);
    expect(() => app.db.run("DELETE FROM item_versions")).toThrow("FOREIGN KEY");
  });

  test("have names that differ in more than capitals", () => {
    const app = boot("movies");
    app.versions.add({ itemId: app.itemId, name: "Cut", qualityProfileId: null });

    expect(() => app.versions.add({ itemId: app.itemId, name: "cut", qualityProfileId: null })).toThrow("UNIQUE");
  });

  test("stop an import whose download changed version meanwhile", async () => {
    const app = boot("movies");
    const uhd = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });
    const { id, folder } = app.finished(UHD, uhd.id);

    app.staged.after = (): void => {
      app.db.run("UPDATE downloads SET version_id = NULL WHERE id = ?", [id]);
    };

    await expect(app.pipeline.importDownload(id, { sourcePath: folder })).rejects.toThrow(
      "was removed during its import",
    );
    expect(app.onDisk()).toEqual({});
    expect(existsSync(path.join(folder, `${UHD}.mkv`))).toBe(true);
  });
});
