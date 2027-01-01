/* eslint-disable import/max-dependencies -- the files go through the real services */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { listRecycled, openRecycle, RECYCLE_JOB } from "../../src/core/library/recycle";
import { removeItem } from "../../src/core/library/removal";
import type { RemovedItem } from "../../src/core/library/removal";
import { restoreRecycled } from "../../src/core/library/restore-recycled";
import type { RestoredBatch } from "../../src/core/library/restore-recycled";
import { findFiles, VIDEOS } from "../../src/core/library/scan/files";
import { removeVersion } from "../../src/core/library/version-removal";
import type { RemovedVersion } from "../../src/core/library/version-removal";
import { createVersionsRepository } from "../../src/core/library/versions";
import type { ItemVersion } from "../../src/core/library/versions";
import type { ModuleContext } from "../../src/core/modules";
import { epub } from "../fixtures/book-files";
import { closeDatabases, JPEG, removal, setup } from "../fixtures/book-library";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  closeDatabases();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const FOLDER = ".cevarr-recycled";
const DAY_MS = 24 * 60 * 60 * 1000;
const WEB = "Film.2020.1080p.WEB-DL.x264-GRP";
const BLURAY = "Film.2020.1080p.BluRay.x264-GRP";
const PROPER = "Film.2020.1080p.BluRay.PROPER.x264-GRP";

const nothing = (): void => undefined;

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
function boot(module: "movies" | "tv" = "movies") {
  const database = createTestDatabase("cevarr-recycle-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const settings = createSettingsService(db, APP_SETTINGS);
  const versions = createVersionsRepository(db);
  const published: { readonly event: string; readonly payload: unknown }[] = [];
  const publish = (event: string, payload: unknown): void => {
    published.push({ event, payload });
  };
  const pipeline = createImportPipeline({ db, downloads, library, settings });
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
  const root = path.join(directory, "library");
  mkdirSync(root);
  const { id: rootFolderId } = library.addRootFolder(module, root);
  const addItem = (): number =>
    library.upsertItem({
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
      rootFolderId,
      folderPath: "",
    }).id;
  const itemId = addItem();
  if (module === "tv") {
    db.run("INSERT INTO series (item_id) VALUES (?)", [itemId]);
    db.run("INSERT INTO seasons (id, series_id, season_number) VALUES (1, ?, 1)", [itemId]);
    for (const episode of [1, 2]) {
      db.run(
        "INSERT INTO episodes (series_id, season_id, episode_number, title, air_date) VALUES (?, 1, ?, 'One', '2020-01-01')",
        [itemId, episode],
      );
    }
  }

  /** Imports a release whose files hold their own names. */
  async function take(
    releaseTitle: string,
    options: { readonly versionId?: number; readonly files?: readonly string[] } = {},
  ): Promise<void> {
    const { versionId = null, files = [releaseTitle] } = options;
    const folder = path.join(directory, "downloads", releaseTitle);
    mkdirSync(folder, { recursive: true });
    for (const file of files) {
      writeFileSync(path.join(folder, `${file}.mkv`), file);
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
      versionId,
    });
    await pipeline.importDownload(id, { sourcePath: folder, replaceBetter: true });
  }

  /** What the library shows, by file name. */
  const shown = (): Record<string, string> =>
    Object.fromEntries(
      createMediaFilesRepository(db)
        .findMediaFilesByItem(itemId)
        .map((file) => [path.basename(file.path), readFileSync(file.path, "utf8")]),
    );
  /** The names of all files outside the recycle folder. */
  const names = (): readonly string[] =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => !name.startsWith(FOLDER) && statSync(path.join(root, name)).isFile())
      .map((name) => path.basename(name))
      .toSorted();
  const deps = {
    db,
    library,
    settings,
    publish,
    downloads,
    downloadsService: {
      deleteForItem: async (): Promise<void> => {
        await Promise.resolve();
      },
    },
  };
  const remove = async (): Promise<RemovedItem | null> => {
    const removed = await removeItem(deps, { module, itemId, deleteFiles: true });
    return removed;
  };
  const putBack = (id: number | undefined = listRecycled(db)[0]?.id): RestoredBatch =>
    restoreRecycled(deps, id ?? 0, nothing);
  const age = (days: number): void => {
    db.query("UPDATE recycled SET created_at = ?").run(new Date(Date.now() - days * DAY_MS).toISOString());
  };
  const runJob = async (): Promise<unknown> => {
    // The job reads no more of the context than this.
    const result = await RECYCLE_JOB.handler({ db, settings } as unknown as ModuleContext);
    return result;
  };
  return {
    db,
    settings,
    versions,
    published,
    root,
    itemId,
    addItem,
    deps,
    take,
    shown,
    names,
    remove,
    putBack,
    age,
    runJob,
    releases: createReleasesRepository(db),
  };
}

describe("a title deleted with its files", () => {
  test("comes back with its files, and leaves no folder behind", async () => {
    const app = boot();
    await app.take(WEB);
    const before = app.shown();

    const removed = await app.remove();
    expect(removed?.undoToken).toBeNull();
    expect(app.names()).toEqual([]);
    expect(existsSync(path.join(app.root, FOLDER, ".ignore"))).toBe(true);
    expect(listRecycled(app.db)).toMatchObject([{ title: "Film", reason: "deleted", files: 1, size: WEB.length }]);

    const restored = app.putBack(removed?.recycledId ?? 0);
    expect(restored).toMatchObject({ itemId: app.itemId, title: "Film", reason: "deleted", files: 1, blocked: [] });
    expect(app.shown()).toEqual(before);
    expect(listRecycled(app.db)).toEqual([]);
    expect(existsSync(path.join(app.root, FOLDER))).toBe(false);
    expect(app.published.map(({ event }) => event)).toEqual(["media.deleted", "media.restored"]);
  });

  test("brings its episodes back linked to their files", async () => {
    const app = boot("tv");
    await app.take("Film.S01E01.1080p.WEB-DL.x264-GRP");
    const linked = (): unknown =>
      app.db.query("SELECT episode_id, media_file_id FROM episode_files ORDER BY episode_id").all();
    const before = linked();
    expect(before).toHaveLength(1);

    await app.remove();
    expect(linked()).toEqual([]);
    app.putBack();

    expect(linked()).toEqual(before);
  });

  test("stays away when the title was added again", async () => {
    const app = boot();
    await app.take(WEB);
    await app.remove();
    app.addItem();

    expect(() => app.putBack()).toThrow("was added again meanwhile");
    expect(app.names()).toEqual([]);
    expect(listRecycled(app.db)).toHaveLength(1);
  });

  test("stays away when another file has its place", async () => {
    const app = boot();
    await app.take(WEB);
    const [file] = createMediaFilesRepository(app.db).findMediaFilesByItem(app.itemId);
    await app.remove();
    mkdirSync(path.dirname(file?.path ?? ""), { recursive: true });
    writeFileSync(file?.path ?? "", "another");

    expect(() => app.putBack()).toThrow("is there already");
    expect(readFileSync(file?.path ?? "", "utf8")).toBe("another");
    expect(listRecycled(app.db)).toHaveLength(1);
  });

  test("is left alone when its files cannot be moved", async () => {
    const app = boot();
    await app.take(WEB);
    const before = app.shown();
    chmodSync(app.root, 0o555);

    await expect(app.remove()).rejects.toThrow("could not be moved to the recycle folder");
    chmodSync(app.root, 0o755);

    expect(app.shown()).toEqual(before);
    expect(listRecycled(app.db)).toEqual([]);
  });

  test("is deleted at once while the recycle folder is off", async () => {
    const app = boot();
    app.settings.set("library.recycleDays", "0");
    await app.take(WEB);

    const removed = await app.remove();

    expect(removed?.recycledId).toBeNull();
    expect(app.names()).toEqual([]);
    expect(existsSync(path.join(app.root, FOLDER))).toBe(false);
  });
});

test("a book comes back with its cover and metadata", async () => {
  const t = await setup({ cover: JPEG });
  await t.importOf({ "a.epub": epub() });
  const before = t.onDisk();
  expect(before.length).toBeGreaterThan(1);
  const deps = { ...removal(t), settings: t.settings };
  t.settings.set("library.recycleDays", "7");

  const removed = await removeItem(deps, { module: "ebooks", itemId: t.item.id, deleteFiles: true });
  expect(readdirSync(t.root)).toEqual([FOLDER]);
  restoreRecycled(deps, removed?.recycledId ?? 0, nothing);

  expect(t.onDisk()).toEqual(before);
  expect(t.rows()).toHaveLength(1);
});

async function removed4k(app: ReturnType<typeof boot>): Promise<ItemVersion> {
  const version = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });
  await app.take("Film.2020.2160p.WEB-DL.x265-GRP", { versionId: version.id });
  const removed = await removeVersion(app.deps, version, { deleteFiles: true, module: "movies", title: "Film" });
  expect((removed as RemovedVersion).recycledId).not.toBeNull();
  expect(app.versions.byId(version.id)).toBeNull();
  return version;
}

describe("a version deleted with its files", () => {
  test("comes back beside the others", async () => {
    const app = boot();
    await app.take(WEB);
    const { id } = await removed4k(app);
    expect(Object.values(app.shown())).toEqual([WEB]);

    app.putBack();

    expect(app.versions.byId(id)?.name).toBe("4K");
    expect(Object.values(app.shown())).toEqual([WEB, "Film.2020.2160p.WEB-DL.x265-GRP"]);
  });

  test("stays away when its name is taken or the title is gone", async () => {
    const app = boot();
    await removed4k(app);
    const { id } = app.versions.add({ itemId: app.itemId, name: "4K", qualityProfileId: null });
    expect(() => app.putBack()).toThrow("Something has taken the place");

    app.db.query("DELETE FROM item_versions WHERE id = ?").run(id);
    await removeItem(app.deps, { module: "movies", itemId: app.itemId, deleteFiles: false });
    expect(() => app.putBack()).toThrow("is no longer in the library");
    expect(app.names()).toEqual([]);
  });
});

describe("a file replaced by an import", () => {
  test("under another name swaps places with the new one, there and back", async () => {
    const app = boot();
    await app.take(WEB);
    const before = app.shown();
    await app.take(BLURAY);
    const after = app.shown();
    expect(Object.values(after)).toEqual([BLURAY]);
    expect(app.names()).toEqual(Object.keys(after));
    expect(listRecycled(app.db)).toMatchObject([{ reason: "replaced", itemId: app.itemId, files: 1 }]);

    expect(app.putBack().blocked).toEqual([BLURAY]);
    expect(app.shown()).toEqual(before);
    expect(app.names()).toEqual(Object.keys(before));
    expect(app.releases.isBlocklisted(BLURAY)).toBe(true);

    app.putBack();
    expect(app.shown()).toEqual(after);
    expect(app.names()).toEqual(Object.keys(after));
  });

  test("under the same name swaps places too", async () => {
    const app = boot();
    await app.take(BLURAY);
    const before = app.shown();
    await app.take(PROPER);
    expect(Object.values(app.shown())).toEqual([PROPER]);
    expect(Object.keys(app.shown())).toEqual(Object.keys(before));

    app.putBack();
    expect(app.shown()).toEqual(before);
    app.putBack();
    expect(Object.values(app.shown())).toEqual([PROPER]);
  });

  test("comes back whichever later file is there now", async () => {
    const app = boot();
    await app.take(WEB);
    await app.take(BLURAY);
    await app.take(PROPER);
    const [second, first] = listRecycled(app.db);

    app.putBack(first?.id);
    expect(Object.values(app.shown())).toEqual([WEB]);
    app.putBack(second?.id);
    expect(Object.values(app.shown())).toEqual([BLURAY]);
    expect(app.names()).toEqual(Object.keys(app.shown()));
    expect(listRecycled(app.db)).toHaveLength(2);
  });

  test("needs the recycle folder for the file that makes way", async () => {
    const app = boot();
    await app.take(WEB);
    await app.take(BLURAY);
    app.settings.set("library.recycleDays", "0");

    expect(() => app.putBack()).toThrow("which is turned off");
    expect(Object.values(app.shown())).toEqual([BLURAY]);
  });

  test("leaves the other episodes alone", async () => {
    const app = boot("tv");
    const [one, two] = ["Film.S01E01.1080p.WEB-DL.x264-GRP", "Film.S01E02.1080p.WEB-DL.x264-GRP"];
    await app.take("Film.S01.1080p.WEB-DL.x264-GRP", { files: [one, two] });
    await app.take("Film.S01E01.1080p.BluRay.x264-GRP");
    expect(Object.values(app.shown()).toSorted()).toEqual(["Film.S01E01.1080p.BluRay.x264-GRP", two]);

    app.putBack();

    expect(Object.values(app.shown()).toSorted()).toEqual([one, two]);
  });

  test("stays in the library when the import fails at its rows", async () => {
    const app = boot();
    await app.take(BLURAY);
    const before = app.shown();
    app.db.run("CREATE TRIGGER refuse BEFORE INSERT ON media_files BEGIN SELECT RAISE(ABORT, 'refused'); END");

    await expect(app.take(PROPER)).rejects.toThrow("refused");

    expect(app.shown()).toEqual(before);
    expect(listRecycled(app.db)).toEqual([]);
    expect(existsSync(path.join(app.root, FOLDER))).toBe(false);
  });

  test("is gone for good while the recycle folder is off", async () => {
    const app = boot();
    app.settings.set("library.recycleDays", "0");
    await app.take(WEB);
    await app.take(BLURAY);

    expect(app.names()).toEqual(Object.keys(app.shown()));
    expect(listRecycled(app.db)).toEqual([]);
  });
});

describe("the recycle folder", () => {
  test("is emptied of what has waited long enough", async () => {
    const app = boot();
    await app.take(WEB);
    await app.remove();
    app.age(6);
    expect(await app.runJob()).toEqual({ deleted: 0 });
    expect(listRecycled(app.db)).toHaveLength(1);

    app.age(8);
    expect(await app.runJob()).toEqual({ deleted: 1 });

    expect(listRecycled(app.db)).toEqual([]);
    expect(existsSync(path.join(app.root, FOLDER))).toBe(false);
    expect(() => app.putBack(1)).toThrow("no longer in the recycle folder");
  });

  test("is emptied once it is turned off", async () => {
    const app = boot();
    await app.take(WEB);
    await app.remove();
    app.settings.set("library.recycleDays", "0");

    expect(await app.runJob()).toEqual({ deleted: 1 });
    expect(existsSync(path.join(app.root, FOLDER))).toBe(false);
  });

  test("loses old folders the database does not know, and nothing else", async () => {
    const app = boot();
    const [old, fresh, foreign] = ["20200101T000000Z-0a1b2c3d", "29990101T000000Z-0a1b2c3d", "holiday"].map((name) =>
      path.join(app.root, FOLDER, name),
    );
    for (const folder of [old, fresh, foreign]) {
      mkdirSync(folder ?? "", { recursive: true });
      writeFileSync(path.join(folder ?? "", "a.mkv"), "a");
    }

    expect(await app.runJob()).toEqual({ deleted: 1 });

    expect(readdirSync(path.join(app.root, FOLDER)).toSorted()).toEqual([path.basename(fresh ?? ""), "holiday"]);
  });

  test("is passed over by a scan", async () => {
    const app = boot();
    await app.take(WEB);
    await app.remove();
    const found = await findFiles(app.root, VIDEOS);
    expect(found).toEqual([]);
  });

  test("does not list a file that was deleted by hand as one to put back", async () => {
    const app = boot();
    await app.take(WEB);
    await app.remove();
    rmSync(path.join(app.root, FOLDER), { recursive: true });

    expect(() => app.putBack()).toThrow("no longer in the recycle folder");
  });

  test("refuses to overwrite a file created at a taken path during batch putBack", async () => {
    const app = boot();
    await app.take(WEB);
    const [file] = createMediaFilesRepository(app.db).findMediaFilesByItem(app.itemId);
    const filePath = file?.path ?? "";
    const batch = openRecycle(app.deps, { module: "movies", itemId: app.itemId, title: "Film", reason: "deleted" });
    expect(batch?.take(filePath)).toBe(true);
    // An external file takes the original path before putBack runs.
    writeFileSync(filePath, "external-replacement");

    batch?.putBack();

    expect(readFileSync(filePath, "utf8")).toBe("external-replacement");
    expect(listRecycled(app.db)).toHaveLength(1);
  });
});
