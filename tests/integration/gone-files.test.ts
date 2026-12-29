import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger } from "../../src/core/logging";
import type { AppEvents, ModuleContext, PublishEvent } from "../../src/core/modules";
import type { LibraryModule } from "../../src/core/libraries";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { goneFilesJob } from "../../src/core/library/gone-files";
import { createScheduler } from "../../src/core/scheduler";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

interface Booted extends LibraryApp {
  readonly folder: string;
  readonly deleted: AppEvents["media.deleted"][];
  /** Lists a file of the item, which is written to disk as well. */
  readonly put: (itemId: number, name: string, episodes?: readonly number[]) => string;
  readonly check: () => Promise<void>;
  readonly listed: (itemId: number) => readonly string[];
}

/** An app whose library of the module has a folder on disk. */
async function boot(module: LibraryModule, active: readonly LibraryModule[] = [module]): Promise<Booted> {
  const app = await bootLibraryApp();
  const folder = mkdtempSync(path.join(tmpdir(), "cevarr-gone-files-"));
  cleanups.push(() => {
    app.close();
    rmSync(folder, { recursive: true, force: true });
  });
  app.library.addRootFolder(module, folder);
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const scheduler = createScheduler({ db: app.db, logger });
  const job = goneFilesJob(active);
  scheduler.register(job);
  const deleted: AppEvents["media.deleted"][] = [];
  const publish: PublishEvent = (event, payload) => {
    if (event === "media.deleted") {
      deleted.push(payload as AppEvents["media.deleted"]);
    }
  };
  const { db, library, downloads } = app;
  return {
    ...app,
    folder,
    deleted,
    put: (itemId, name, episodes = []): string => {
      const file = path.join(folder, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "data");
      app.addFile(itemId, name, { path: file, episodes });
      return file;
    },
    check: async (): Promise<void> => {
      await scheduler.run(job.name, { db, library, downloads, logger, publish } as unknown as ModuleContext);
    },
    listed: (itemId): readonly string[] =>
      createMediaFilesRepository(db)
        .findMediaFilesByItem(itemId)
        .map((file) => file.path),
  };
}

describe("library files deleted outside Cevarr", () => {
  test("a movie without its file is missing again and says why", async () => {
    const app = await boot("movies");
    const gone = app.addMovie("Arrival");
    const kept = app.addMovie("Blade Runner");
    const goneFile = app.put(gone, "Arrival/Arrival.mkv");
    const keptFile = app.put(kept, "Blade/Blade.mkv");
    rmSync(path.dirname(goneFile), { recursive: true });

    await app.check();

    expect(app.listed(gone)).toEqual([]);
    expect(app.listed(kept)).toEqual([keptFile]);
    expect(app.deleted).toEqual([{ itemId: gone, paths: [goneFile] }]);
    const wanted = await app.get("/wanted?kind=movies");
    expect(wanted.html).toContain("Arrival");
    expect(wanted.html).not.toContain("Blade Runner");
    const history = await app.get("/history");
    expect(history.html).toContain("Arrival.mkv is no longer on disk");
  });

  test("an album that lost one of its tracks keeps the others", async () => {
    const app = await boot("music");
    const album = app.addAlbum("Album");
    const first = app.put(album, "Artist/Album/01.flac");
    const second = app.put(album, "Artist/Album/02.flac");
    const third = app.put(album, "Artist/Album/03.flac");
    rmSync(first);
    rmSync(third);

    await app.check();

    expect(app.listed(album)).toEqual([second]);
    const history = await app.get("/history");
    expect(history.html).toContain("2 files are no longer on disk");
  });

  test("only the episode of the file is wanted again", async () => {
    const app = await boot("tv");
    const seriesId = app.addSeries();
    const seasonId = app.addSeason(seriesId, 1);
    const one = app.addEpisode({ seriesId, seasonId, number: 1 });
    const two = app.addEpisode({ seriesId, seasonId, number: 2 });
    const file = app.put(seriesId, "Show/1.mkv", [one]);
    const other = app.put(seriesId, "Show/2.mkv", [two]);
    rmSync(file);

    await app.check();

    expect(app.listed(seriesId)).toEqual([other]);
    expect(app.downloads.listHistory({ limit: 5 }).map(({ eventType, episodeId }) => [eventType, episodeId])).toEqual([
      ["file_gone", one],
    ]);
  });

  test("a missing or empty folder changes nothing and shows on the dashboard until it is back", async () => {
    const app = await boot("movies");
    const movie = app.addMovie("Movie");
    const file = app.put(movie, "Movie/Movie.mkv");
    const away = `${app.folder}-away`;
    renameSync(app.folder, away);

    await app.check();
    expect(app.listed(movie)).toEqual([file]);
    const missing = await app.get("/");
    expect(missing.html).toContain(`The files in ${app.folder} cannot be found.`);

    mkdirSync(app.folder);
    await app.check();
    expect(app.listed(movie)).toEqual([file]);
    const empty = await app.get("/");
    expect(empty.html).toContain("cannot be found.");

    rmSync(app.folder, { recursive: true });
    renameSync(away, app.folder);
    await app.check();
    expect(app.listed(movie)).toEqual([file]);
    const back = await app.get("/");
    expect(back.html).not.toContain("cannot be found.");
    expect(app.deleted).toEqual([]);
  });

  test("another disk in place of the folder changes nothing", async () => {
    const app = await boot("movies");
    const first = app.addMovie("First");
    const second = app.addMovie("Second");
    rmSync(path.dirname(app.put(first, "First/First.mkv")), { recursive: true });
    rmSync(path.dirname(app.put(second, "Second/Second.mkv")), { recursive: true });
    writeFileSync(path.join(app.folder, "something-else"), "");

    await app.check();

    expect(app.listed(first)).toHaveLength(1);
    expect(app.listed(second)).toHaveLength(1);
    expect(app.deleted).toEqual([]);
  });

  test("a library that is switched off is left alone", async () => {
    const app = await boot("movies", ["music"]);
    const movie = app.addMovie("Movie");
    app.put(app.addMovie("Blade Runner"), "Blade.mkv");
    rmSync(app.put(movie, "Movie.mkv"));

    await app.check();

    expect(app.listed(movie)).toHaveLength(1);
  });
});
