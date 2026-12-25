/* eslint-disable import/max-dependencies -- integration test composes the module with the core */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { connectModuleEvents, createEventBus } from "../../src/core/events";
import { createMediaFilesRepository } from "../../src/core";
import type { ModuleContext, PublishEvent } from "../../src/core/modules";
import { removeRows } from "../../src/core/removed-rows";
import { createSubtitlesModule, stopSubtitles } from "../../src/modules/subtitles";
import { SubtitleProviderError } from "../../src/modules/subtitles/opensubtitles-types";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import type { SubtitleService } from "../../src/modules/subtitles/service";
import {
  candidate,
  createFakeProvider,
  createSubtitleLibrary,
  providerIdFor,
  sidecar,
  subtitleBody,
  videoOf,
} from "../fixtures/subtitles";
import type { FakeProvider, SubtitleLibrary } from "../fixtures/subtitles";

const DAY_MS = 24 * 60 * 60 * 1000;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- the queue stops before its database closes
    await cleanup();
  }
});

interface App extends SubtitleLibrary {
  readonly bus: ReturnType<typeof createEventBus>;
  readonly provider: FakeProvider;
  readonly clock: { now: number };
  readonly service: SubtitleService;
  readonly count: (table: string) => number;
  /** An imported movie, searched by the import. */
  readonly movie: (title?: string) => Promise<{ itemId: number; video: string }>;
}

function boot(): App {
  const bus = createEventBus();
  const library = createSubtitleLibrary(bus.publish);
  cleanups.push(library.close);
  const provider = createFakeProvider();
  const clock = { now: Date.now() };
  const service = createSubtitleService({
    db: library.db,
    settings: library.settings,
    logger: library.logger,
    provider,
    now: () => clock.now,
  });
  cleanups.push(service.stop);
  bus.subscribe({ event: "import.finished", handler: service.importFinished });
  bus.subscribe({ event: "media.deleted", handler: service.mediaDeleted });

  function count(table: string): number {
    return (
      library.db.query<{ total: number }, []>(`SELECT COUNT(*) AS total FROM ${table}`).get()
        ?.total ?? 0
    );
  }

  async function movie(title = "Arrival"): Promise<{ itemId: number; video: string }> {
    const itemId = library.addMovie(title);
    const video = await library.importVideo(itemId);
    await service.idle();
    return { itemId, video };
  }

  return { ...library, bus, provider, clock, service, count, movie };
}

describe("searching", () => {
  test("an import puts the subtitle beside the video", async () => {
    const app = boot();
    app.wishLanguages("en");

    const { video } = await app.movie();

    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("Downloaded"));
    expect(app.count("subtitle_files")).toBe(1);
    expect(app.count("subtitle_history")).toBe(1);
    expect(app.count("subtitle_searches")).toBe(0);
  });

  test("nothing happens without languages", async () => {
    const app = boot();

    const { itemId, video } = await app.movie();
    const stats = await app.service.runSearch();
    await app.service.view(videoOf(app.db, itemId).id);

    expect(stats).toEqual({
      filesChecked: 0,
      searched: 0,
      downloaded: 0,
      missing: 0,
      unwritable: 0,
      stoppedBy: null,
    });
    expect(app.provider.searches).toEqual([]);
    expect(app.count("subtitle_probes")).toBe(0);
    expect(app.count("subtitle_searches")).toBe(0);
    expect(readdirSync(path.dirname(video))).toEqual([path.basename(video)]);
  });

  test("the job and an import event at once give one download", async () => {
    const bus = createEventBus();
    const library = createSubtitleLibrary(bus.publish);
    const provider = createFakeProvider();
    const module = createSubtitlesModule({ provider });
    cleanups.push(library.close, async () => stopSubtitles(library.db));
    const context = {
      db: library.db,
      settings: library.settings,
      logger: library.logger,
    } as unknown as ModuleContext;
    library.wishLanguages("en");
    const itemId = library.addMovie("Arrival");
    const announced: Parameters<PublishEvent>[] = [];
    bus.subscribe({
      event: "import.finished",
      handler: (payload) => {
        announced.push(["import.finished", payload]);
      },
    });
    const video = await library.importVideo(itemId);
    connectModuleEvents({ bus, context, modules: [module] });

    const [event] = announced;
    if (event === undefined) {
      throw new Error("expected an import event");
    }
    const run = module.jobs[0]?.handler(context);
    bus.publish(...event);
    await run;
    // The job has ended; a further queued run waits for the event's search.
    await module.jobs[0]?.handler(context);

    expect(provider.downloads).toEqual(["1"]);
    expect(existsSync(sidecar(video, "en"))).toBe(true);
  });

  test("a miss is searched on every run for three weeks, then weekly", async () => {
    const app = boot();
    app.wishLanguages("de");
    const start = app.clock.now;
    await app.movie();
    const searchesAfter = async (days: number): Promise<number> => {
      app.clock.now = start + days * DAY_MS;
      await app.service.runSearch();
      return app.provider.searches.length;
    };

    expect(await searchesAfter(1)).toBe(2);
    expect(await searchesAfter(20)).toBe(3);
    expect(await searchesAfter(22)).toBe(3);
    expect(await searchesAfter(28)).toBe(4);
    expect(await searchesAfter(29)).toBe(4);
  });

  test("a changed file starts over", async () => {
    const app = boot();
    app.wishLanguages("de");
    const { video } = await app.movie();
    app.clock.now += 22 * DAY_MS;
    await app.service.runSearch();
    app.clock.now += DAY_MS;
    writeFileSync(video, "another video");

    await app.service.runSearch();

    expect(app.provider.searches).toHaveLength(3);
  });

  test("a used up quota ends the run and leaves the rest due", async () => {
    const app = boot();
    const first = app.addMovie("First");
    const second = app.addMovie("Second");
    await app.importVideo(first);
    await app.importVideo(second);
    app.wishLanguages("en");
    app.provider.onDownload = (): string => {
      app.provider.status = {
        status: "parked",
        kind: "quota",
        reason: "used up",
        until: null,
        remaining: 0,
      };
      throw new SubtitleProviderError("quota", "The daily quota is used up.");
    };

    const stats = await app.service.runSearch();

    expect(stats).toMatchObject({ searched: 1, downloaded: 0, missing: 2, stoppedBy: "quota" });
    expect(app.provider.searches).toHaveLength(1);
    expect(
      app.db.query("SELECT 1 FROM subtitle_searches WHERE last_searched_at IS NOT NULL").all(),
    ).toEqual([]);
  });
});

describe("files on disk", () => {
  test("a subtitle that is already there is left alone", async () => {
    const app = boot();
    const itemId = app.addMovie("Arrival");
    const video = await app.importVideo(itemId);
    writeFileSync(sidecar(video, "en"), "from the admin");
    app.wishLanguages("en");

    await app.service.runSearch();

    expect(app.provider.searches).toEqual([]);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe("from the admin");
  });

  test("a file that appears during an automatic download is kept", async () => {
    const app = boot();
    const itemId = app.addMovie("Arrival");
    const video = await app.importVideo(itemId);
    app.wishLanguages("en");
    app.provider.onDownload = (): string => {
      writeFileSync(sidecar(video, "en"), "from the admin");
      return subtitleBody("Downloaded");
    };

    const stats = await app.service.runSearch();

    expect(stats.downloaded).toBe(0);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe("from the admin");
    expect(app.count("subtitle_files")).toBe(0);
  });

  test("a manual download never replaces an existing or edited file", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId, video } = await app.movie();
    const target = sidecar(video, "en");
    writeFileSync(target, "edited by the admin");
    const { id } = videoOf(app.db, itemId);
    await app.service.manualSearch(id);

    const result = await app.service.manualDownload(id, "opensubtitles:1");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("already exists");
    expect(readFileSync(target, "utf8")).toBe("edited by the admin");
    expect(readdirSync(path.dirname(video)).toSorted()).toEqual(
      [path.basename(target), path.basename(video)].toSorted(),
    );
  });

  test("an upgrade removes the old own subtitle and keeps the admin's", async () => {
    const app = boot();
    app.wishLanguages("en");
    const itemId = app.addMovie("Arrival");
    const old = await app.importVideo(itemId, "Arrival.2020.720p.WEB-DL.x264-GRP");
    await app.service.idle();
    writeFileSync(sidecar(old, "de"), "from the admin");
    expect(existsSync(sidecar(old, "en"))).toBe(true);

    const upgraded = await app.importVideo(itemId, "Arrival.2020.1080p.WEB-DL.x264-GRP");
    await app.service.idle();

    expect(upgraded).not.toBe(old);
    expect(existsSync(sidecar(old, "en"))).toBe(false);
    expect(existsSync(sidecar(old, "de"))).toBe(true);
    expect(existsSync(sidecar(upgraded, "en"))).toBe(true);
  });

  test("a video replaced at the same path gets a new subtitle", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId, video } = await app.movie();
    await Bun.sleep(5);
    app.provider.onDownload = (): string => subtitleBody("For the new video");

    expect(await app.importVideo(itemId)).toBe(video);
    await app.service.idle();

    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("For the new video"));
    expect(app.count("subtitle_files")).toBe(1);
  });

  test("deleting the videos removes only unchanged own subtitles", async () => {
    const app = boot();
    app.wishLanguages("en");
    const kept = await app.movie("Kept");
    const removed = await app.movie("Removed");
    writeFileSync(sidecar(kept.video, "en"), "edited by the admin");

    for (const { itemId, video } of [kept, removed]) {
      unlinkSync(video);
      removeRows(app.db, "items", itemId);
      app.bus.publish("media.deleted", { itemId, paths: [video] });
    }
    await app.service.idle();

    expect(readFileSync(sidecar(kept.video, "en"), "utf8")).toBe("edited by the admin");
    expect(existsSync(sidecar(removed.video, "en"))).toBe(false);
    expect(app.count("subtitle_files")).toBe(0);
  });
});

function ioError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("failures that repeat", () => {
  test("a file that ends a run goes to the back", async () => {
    const app = boot();
    await app.importVideo(app.addMovie("First"));
    await app.importVideo(app.addMovie("Second"));
    app.wishLanguages("en");
    const search = spyOn(app.provider, "search").mockImplementation(async (request) => {
      if (String(request.tmdbId) === providerIdFor("Second")) {
        throw new SubtitleProviderError("unavailable", "OpenSubtitles answered 500.");
      }
      return [candidate()];
    });
    cleanups.push(() => {
      search.mockRestore();
    });

    const first = await app.service.runSearch();
    app.clock.now += DAY_MS;
    const second = await app.service.runSearch();

    expect(first).toMatchObject({ downloaded: 0, stoppedBy: "unavailable" });
    expect(second.downloaded).toBe(1);
  });

  test("a download that gives nothing makes the file wait seven days", async () => {
    const app = boot();
    app.wishLanguages("en");
    app.provider.results = ["1", "2", "3"].map((fileId) => candidate({ fileId }));
    app.provider.onDownload = (): string => "not a subtitle";
    const { itemId } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    // A second service on the same database, as after a restart.
    const restarted = createSubtitleService({
      db: app.db,
      settings: app.settings,
      logger: app.logger,
      provider: app.provider,
      now: () => app.clock.now,
    });
    cleanups.push(restarted.stop);

    app.clock.now += 6 * DAY_MS;
    await restarted.runSearch();
    const view = await restarted.view(id);
    expect(app.provider.downloads).toHaveLength(2);
    expect(view?.waitUntil).not.toBeNull();

    app.clock.now += DAY_MS + 1;
    await restarted.runSearch();
    expect(app.provider.downloads).toEqual(["1", "2", "3"]);
  });

  test("a manual search or a changed file ends the wait", async () => {
    const app = boot();
    app.wishLanguages("en");
    app.provider.onDownload = (): string => {
      throw new SubtitleProviderError("badResponse", "OpenSubtitles sent no link.");
    };
    const { itemId, video } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    await app.service.runSearch();
    expect(app.provider.downloads).toHaveLength(1);

    await app.service.manualSearch(id);
    await app.service.runSearch();
    expect(app.provider.downloads).toHaveLength(2);

    writeFileSync(video, "another video");
    await app.service.runSearch();
    expect(app.provider.downloads).toHaveLength(3);
  });

  test("a refused write leaves the rest of that folder for later", async () => {
    const app = boot();
    const first = await app.importVideo(app.addMovie("First"));
    const second = app.addMovie("Second");
    const moved = path.join(path.dirname(first), "second.mkv");
    renameSync(await app.importVideo(second), moved);
    app.db.query("UPDATE media_files SET path = ? WHERE item_id = ?").run(moved, second);
    app.wishLanguages("en");
    const fsPromises = await import("node:fs/promises");
    const link = spyOn(fsPromises, "link").mockRejectedValue(ioError("EACCES"));
    cleanups.push(() => {
      link.mockRestore();
    });

    await app.service.runSearch();

    expect(app.provider.downloads).toHaveLength(1);
  });
});

describe("limits and failures", () => {
  test("a run asks for at most two files per language and blocks refused ones", async () => {
    const app = boot();
    app.wishLanguages("en");
    app.provider.results = ["1", "2", "3"].map((fileId) => candidate({ fileId }));
    app.provider.onDownload = (): string => "not a subtitle";

    await app.movie();

    expect(app.provider.downloads).toHaveLength(2);
    expect(app.count("subtitle_blocklist")).toBe(2);
  });

  test("a name that is too long costs no download and counts as a miss", async () => {
    const app = boot();
    const itemId = app.addMovie("Arrival");
    const video = await app.importVideo(itemId);
    const long = path.join(path.dirname(video), `${"x".repeat(249)}.mkv`);
    renameSync(video, long);
    app.db.query("UPDATE media_files SET path = ?").run(long);
    app.wishLanguages("en");

    await app.service.runSearch();

    expect(app.provider.downloads).toEqual([]);
    expect(
      app.db.query("SELECT 1 FROM subtitle_searches WHERE last_searched_at IS NOT NULL").all(),
    ).toHaveLength(1);
  });

  test("a full disk counts as a miss and ends the run", async () => {
    const app = boot();
    await app.importVideo(app.addMovie("First"));
    await app.importVideo(app.addMovie("Second"));
    app.wishLanguages("en");
    // The module object itself, so that a spy reaches the named imports of the code under test.
    const fsPromises = await import("node:fs/promises");
    const link = spyOn(fsPromises, "link").mockRejectedValue(ioError("ENOSPC"));
    cleanups.push(() => {
      link.mockRestore();
    });

    const stats = await app.service.runSearch();

    expect(stats).toMatchObject({ searched: 1, downloaded: 0, stoppedBy: "storage" });
    expect(
      app.db.query("SELECT 1 FROM subtitle_searches WHERE last_searched_at IS NOT NULL").all(),
    ).toHaveLength(1);
  });

  test("a manual download over an own file is not asked for", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    await app.service.manualSearch(id);

    const result = await app.service.manualDownload(id, "opensubtitles:1");

    expect(result.message).toContain('"Replace"');
    expect(app.provider.downloads).toHaveLength(1);
  });

  test("another result replaces the saved subtitle without blocking it", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId, video } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    app.provider.results = [candidate(), candidate({ fileId: "2" })];
    app.provider.onDownload = (): string => subtitleBody("Better");
    await app.service.manualSearch(id);

    const result = await app.service.manualDownload(id, "opensubtitles:2", true);

    expect(result.ok).toBe(true);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("Better"));
    expect(app.db.query("SELECT provider_file_id FROM subtitle_files").values()).toEqual([["2"]]);
    expect(app.count("subtitle_blocklist")).toBe(0);
    expect(app.db.query("SELECT event FROM subtitle_history ORDER BY id").values()).toEqual([
      ["downloaded"],
      ["removed"],
      ["downloaded"],
    ]);
  });

  test("a replacement that cannot be used leaves the saved subtitle", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId, video } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    app.provider.results = [candidate({ fileId: "2" })];
    app.provider.onDownload = (): string => "not a subtitle";
    await app.service.manualSearch(id);

    const result = await app.service.manualDownload(id, "opensubtitles:2", true);

    expect(result.ok).toBe(false);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("Downloaded"));
    expect(app.count("subtitle_files")).toBe(1);
  });

  test("a file edited while its replacement is fetched is kept", async () => {
    const app = boot();
    app.wishLanguages("en");
    const { itemId, video } = await app.movie();
    const { id } = videoOf(app.db, itemId);
    app.provider.results = [candidate({ fileId: "2" })];
    app.provider.onDownload = (): string => {
      writeFileSync(sidecar(video, "en"), "edited by the admin");
      return subtitleBody("Better");
    };
    await app.service.manualSearch(id);

    const result = await app.service.manualDownload(id, "opensubtitles:2", true);

    expect(result.ok).toBe(false);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe("edited by the admin");
  });

  test("without a usable id only a file hash is searched", async () => {
    const app = boot();
    const itemId = app.addMovie("");
    const video = await app.importVideo(itemId);
    const { id } = videoOf(app.db, itemId);
    app.wishLanguages("en");
    await app.service.runSearch();
    const blocked = await app.service.view(id);
    expect(app.provider.searches).toEqual([]);
    expect(blocked?.searchBlocked).toContain("file hash");

    writeFileSync(video, new Uint8Array(200_000).fill(1));
    app.provider.results = [
      candidate({ fileId: "1" }),
      candidate({ fileId: "2", hashMatch: true }),
    ];
    await app.service.manualSearch(id);
    const listed = await app.service.view(id);
    await app.service.runSearch();

    expect(app.provider.searches[0]).toMatchObject({ tmdbId: null, episode: null });
    expect(listed?.results?.map((entry) => entry.choice.candidate.fileId)).toEqual(["2"]);
    expect(app.provider.downloads).toEqual(["2"]);
  });

  test("results of a search do not carry over to another file", async () => {
    const app = boot();
    app.wishLanguages("de");
    const first = app.addMovie("First");
    await app.importVideo(first);
    await app.service.idle();
    const { id } = videoOf(app.db, first);
    app.provider.results = [candidate({ language: "de" })];
    await app.service.manualSearch(id);
    createMediaFilesRepository(app.db).deleteMediaFile(id);
    const second = app.addMovie("Second");
    app.wishLanguages();
    const video = await app.importVideo(second);
    await app.service.idle();
    app.wishLanguages("de");
    expect(videoOf(app.db, second).id).toBe(id);

    const view = await app.service.view(id);
    const result = await app.service.manualDownload(id, "opensubtitles:1");

    expect(view).toMatchObject({ results: null, staleResults: true });
    expect(result.message).toContain("Search again");
    expect(existsSync(sidecar(video, "de"))).toBe(false);
  });

  test("never searched files come first and unwritable folders are skipped", async () => {
    const app = boot();
    const imported: { title: string; video: string; id: number }[] = [];
    for (const title of ["Older", "Oldest", "Locked", "New"]) {
      const itemId = app.addMovie(title);
      // eslint-disable-next-line eslint/no-await-in-loop -- in this order
      const video = await app.importVideo(itemId);
      imported.push({ title, video, id: videoOf(app.db, itemId).id });
    }
    app.wishLanguages("en");
    app.provider.results = [];
    const tried = (days: number): string => new Date(app.clock.now - days * DAY_MS).toISOString();
    for (const [index, days] of [
      [0, 2],
      [1, 1],
    ] as const) {
      app.db
        .query("INSERT INTO subtitle_attempts (media_file_id, last_attempt_at) VALUES (?, ?)")
        .run(imported[index]?.id ?? 0, tried(days));
    }
    const folder = path.dirname(imported[2]?.video ?? "");
    chmodSync(folder, 0o555);
    cleanups.push(() => {
      chmodSync(folder, 0o755);
    });

    const stats = await app.service.runSearch();
    const view = await app.service.view(imported[2]?.id ?? 0);

    expect(app.provider.searches.map((request) => request.tmdbId)).toEqual(
      ["New", "Older", "Oldest"].map((title) => providerIdFor(title)),
    );
    expect(stats).toMatchObject({ searched: 3, unwritable: 1 });
    expect(view?.writable).toBe(false);
  });

  test("a copy that fails leaves no partial file", async () => {
    const app = boot();
    const itemId = app.addMovie("Arrival");
    const video = await app.importVideo(itemId);
    app.wishLanguages("en");
    const fsPromises = await import("node:fs/promises");
    const link = spyOn(fsPromises, "link").mockRejectedValue(ioError("EPERM"));
    const copy = spyOn(fsPromises, "copyFile").mockImplementation(async (_source, target) => {
      writeFileSync(String(target), "half");
      throw ioError("EIO");
    });
    cleanups.push(() => {
      link.mockRestore();
      copy.mockRestore();
    });

    await app.service.runSearch();

    expect(readdirSync(path.dirname(video))).toEqual([path.basename(video)]);
  });
});

async function filled(): Promise<App & { itemId: number; mediaFileId: number }> {
  const app = boot();
  app.wishLanguages("en", "de");
  const { itemId } = await app.movie();
  const { id } = videoOf(app.db, itemId);
  app.service.setExcluded(id, true);
  for (const table of ["files", "probes", "searches", "exclusions", "history"]) {
    expect(app.count(`subtitle_${table}`)).toBe(1);
  }
  return { ...app, itemId, mediaFileId: id };
}

describe("deleting with subtitle rows present", () => {
  test("an item takes its subtitle rows with it", async () => {
    const app = await filled();

    expect(removeRows(app.db, "items", app.itemId)).not.toBeNull();

    for (const table of ["probes", "searches", "exclusions", "history"]) {
      expect(app.count(`subtitle_${table}`)).toBe(0);
    }
    // The record of the file on disk stays, to remove it by its video path.
    expect(app.count("subtitle_files")).toBe(1);
  });

  test("a media file leaves files and history behind", async () => {
    const app = await filled();

    expect(createMediaFilesRepository(app.db).deleteMediaFile(app.mediaFileId)).toBe(true);

    expect(app.count("subtitle_probes")).toBe(0);
    expect(app.count("subtitle_searches")).toBe(0);
    expect(app.count("subtitle_files")).toBe(1);
    expect(app.count("subtitle_history")).toBe(1);
  });
});
