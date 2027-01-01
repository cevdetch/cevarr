import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLogger, loadConfig, runMigrations } from "../../src/core";
import { createAuthService } from "../../src/core/auth/auth";
import { removeItem } from "../../src/core/library/removal";
import { restoreRecycled } from "../../src/core/library/restore-recycled";
import { excludeDeletedItem, isListExcluded } from "../../src/core/lists/exclusions";
import { previewImportList } from "../../src/core/lists/preview";
import { createImportListRepository } from "../../src/core/lists/repository";
import { DAILY_ADD_LIMIT, LIST_SYNC_JOB, syncAllEnabledLists, syncImportList } from "../../src/core/lists/sync";
import { TmdbError } from "../../src/core/metadata/types";
import type { MetadataProvider, TmdbListEntry, TmdbListResult } from "../../src/core/metadata/types";
import type { AddChoice, RequestSource, RequestSources } from "../../src/core/requests/types";
import { createCevarrApp } from "../../src/create-app";
import { listSnapshots, purgeSnapshot } from "../../src/core/undo";
import { ALL_MODULES } from "../../src/modules";
import { createTestDatabase } from "../fixtures/database";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const { token } of listSnapshots()) {
    purgeSnapshot(token);
  }
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- stop app before closing DB
    await cleanup();
  }
});

const unused = async (): Promise<never> => {
  throw new Error("not used");
};

function movieEntry(id: number): TmdbListEntry {
  return { id: String(id), type: "movie", title: `Film ${String(id)}`, year: 2024, posterPath: null };
}

function fakeMetadata(readList: () => Promise<TmdbListResult>): MetadataProvider {
  return {
    searchMovies: unused,
    getMovie: async (id) => ({
      id,
      title: `Film ${id}`,
      year: 2024,
      overview: "",
      posterPath: null,
      runtime: 100,
      releaseDate: "2024-01-01",
      studio: "",
      certification: "",
      originalLanguage: "en",
      titles: [],
    }),
    searchSeries: unused,
    getSeries: unused,
    getSeasonEpisodes: unused,
    getMovieExternalIds: unused,
    getSeriesExternalIds: unused,
    findById: unused,
    getList: readList,
    getCollection: unused,
  };
}

function recordingSources(app: LibraryApp): {
  readonly sources: RequestSources;
  readonly added: { readonly providerId: string; readonly choice: AddChoice }[];
} {
  const added: { readonly providerId: string; readonly choice: AddChoice }[] = [];
  const movies: RequestSource = {
    hint: "",
    search: async () => [],
    lookup: async () => null,
    itemId: (providerId) => app.library.findItemByProvider("tmdb", providerId, "movie")?.id ?? null,
    add: async (providerId, choice) => {
      added.push({ providerId, choice });
      const itemId = app.addMovie(`Film ${providerId}`, undefined, choice.monitored ?? true);
      app.db.run("UPDATE items SET provider_id = ?, root_folder_id = ? WHERE id = ?", [
        providerId,
        choice.rootFolderId,
        itemId,
      ]);
      return { ok: true };
    },
  };
  return { sources: new Map([["movies", movies]]), added };
}

describe("list daily sync rules (Q4, Q5, exclusions)", () => {
  test("first run adds only previewed IDs, later runs cap at 20/day, empty/error changes nothing, leaving titles stay", async () => {
    let remote: TmdbListResult | "error" = {
      id: "42",
      name: "List 42",
      truncated: false,
      entries: [movieEntry(1), movieEntry(2)],
    };
    const metadata = fakeMetadata(async () => {
      if (remote === "error") {
        throw new TmdbError("down", 503);
      }
      return remote;
    });
    const app = await bootLibraryApp({
      modules: ["movies", "tv"],
      metadata,
    });
    cleanups.push(app.close);
    app.settings.set("metadata.tmdbApiKey", "key");
    app.library.addRootFolder("movies", "/media/movies");
    const repo = createImportListRepository(app.db);
    const { sources, added } = recordingSources(app);
    const logger = createLogger({ level: "error", sink: discardLogLine });

    const created = repo.create({
      name: "List 42",
      source: "tmdb_list",
      externalId: "42",
      module: "movies",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });

    // Cannot sync before preview.
    const unpreviewed = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources },
      created,
    );
    expect(unpreviewed).toEqual({ ok: false, reason: "Preview this list before syncing it." });

    const preview = await previewImportList({
      db: app.db,
      settings: app.settings,
      metadata,
      list: created,
    });
    expect(preview.ok).toBe(true);
    const previewed = repo.findById(created.id);
    if (previewed === null) {
      throw new Error("missing list");
    }

    // First run sees a new unpreviewed title (3) -> adds ONLY previewed 1 and 2, unmonitored.
    remote = { id: "42", name: "List 42", truncated: false, entries: [movieEntry(1), movieEntry(2), movieEntry(3)] };
    const day1 = new Date("2026-06-01T04:30:00.000Z");
    const first = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources, now: () => day1 },
      previewed,
    );
    expect(first).toEqual({ ok: true, added: 2, skipped: 1, capped: 0, failed: 0 });
    expect(added.map(({ providerId }) => providerId)).toEqual(["1", "2"]);
    expect(added.every(({ choice }) => choice.monitored === false)).toBe(true);

    // Title 1 leaves the list -> stays in library (Q4 Option A).
    // Empty and error answers leave lastSyncedAt and library untouched.
    const syncedAtDay1 = repo.findById(created.id)?.lastSyncedAt;
    remote = { id: "42", name: "List 42", truncated: false, entries: [] };
    const empty = await syncAllEnabledLists({
      db: app.db,
      settings: app.settings,
      logger,
      metadata,
      sources,
      now: () => new Date("2026-06-02T04:30:00.000Z"),
    });
    expect(empty.errors).toBe(1);
    expect(repo.findById(created.id)?.lastSyncedAt).toBe(syncedAtDay1);

    remote = "error";
    const errored = await syncAllEnabledLists({
      db: app.db,
      settings: app.settings,
      logger,
      metadata,
      sources,
      now: () => new Date("2026-06-02T04:30:00.000Z"),
    });
    expect(errored.errors).toBe(1);
    expect(repo.findById(created.id)?.lastSyncedAt).toBe(syncedAtDay1);

    // Day 2 has 25 new movies (and title 1 is gone) -> caps at DAILY_ADD_LIMIT (20), keeps title 1.
    const day2Entries = Array.from({ length: 25 }, (_, index) => movieEntry(100 + index));
    remote = { id: "42", name: "List 42", truncated: false, entries: day2Entries };
    const day2 = await syncAllEnabledLists({
      db: app.db,
      settings: app.settings,
      logger,
      metadata,
      sources,
      now: () => new Date("2026-06-02T04:30:00.000Z"),
    });
    expect(day2).toMatchObject({ listsChecked: 1, added: DAILY_ADD_LIMIT, capped: 5, errors: 0 });
    expect(app.library.findItemByProvider("tmdb", "1", "movie")).not.toBeNull();

    // A second run on the same UTC day adds 0 more.
    const day2Repeat = await syncAllEnabledLists({
      db: app.db,
      settings: app.settings,
      logger,
      metadata,
      sources,
      now: () => new Date("2026-06-02T12:00:00.000Z"),
    });
    expect(day2Repeat).toMatchObject({ added: 0, capped: 5, errors: 0 });

    // Deleting the list keeps list_additions intact (ON DELETE SET NULL) so daily limit cannot be bypassed.
    repo.remove(created.id);
    expect(repo.countDailyAdditionsSince("2026-06-02T00:00:00.000Z")).toBe(DAILY_ADD_LIMIT);
  });

  test("keeps lastSyncedAt null when every first-run add fails and rejects overlapping syncs", async () => {
    const { promise: gate, resolve: releaseFirst } = Promise.withResolvers<boolean>();
    let callCount = 0;
    const metadata = fakeMetadata(async () => {
      callCount += 1;
      if (callCount === 2) {
        await gate;
      }
      return { id: "9", name: "Race", truncated: false, entries: [movieEntry(10)] };
    });
    const app = await bootLibraryApp({ modules: ["movies", "tv"], metadata });
    cleanups.push(app.close);
    app.settings.set("metadata.tmdbApiKey", "key");
    app.library.addRootFolder("movies", "/media/movies");
    const repo = createImportListRepository(app.db);
    const list = repo.create({
      name: "Race",
      source: "tmdb_list",
      externalId: "9",
      module: "movies",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    const logger = createLogger({ level: "error", sink: discardLogLine });
    await previewImportList({ db: app.db, settings: app.settings, metadata, list });
    const previewed = repo.findById(list.id);
    if (previewed === null) {
      throw new Error("missing list");
    }
    const failingSources: RequestSources = new Map([
      [
        "movies",
        {
          hint: "",
          search: async () => [],
          lookup: async () => null,
          itemId: () => null,
          add: async () => {
            throw new Error("TMDB timeout");
          },
        },
      ],
    ]);

    const firstAttempt = syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources: failingSources },
      previewed,
    );
    const overlapping = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources: failingSources },
      previewed,
    );
    expect(overlapping).toEqual({ ok: false, reason: "A list sync is already running." });
    releaseFirst(true);
    const outcome = await firstAttempt;
    expect(outcome).toEqual({ ok: true, added: 0, skipped: 0, capped: 0, failed: 1 });
    expect(repo.findById(list.id)?.lastSyncedAt).toBeNull();
  });

  test("deleted titles are excluded across preview and sync, and un-excluded on recycle restore and undo", async () => {
    const temp = createTestDatabase("cevarr-list-exclude-");
    cleanups.push(temp.close);
    const root = path.join(temp.directory, "movies");
    mkdirSync(root);
    const filePath = path.join(root, "Film 55.mkv");
    writeFileSync(filePath, "data");

    const metadata = fakeMetadata(async () => ({
      id: "7",
      name: "Excl",
      truncated: false,
      entries: [movieEntry(55)],
    }));
    const app = await bootLibraryApp({
      modules: ["movies", "tv"],
      metadata,
    });
    cleanups.push(app.close);
    app.settings.set("metadata.tmdbApiKey", "key");
    const folder = app.library.addRootFolder("movies", root);
    const itemId = app.addMovie("Film 55", root, true);
    app.db.run("UPDATE items SET provider_id = '55', root_folder_id = ? WHERE id = ?", [folder.id, itemId]);
    app.addFile(itemId, "Film 55.mkv", { path: filePath });

    // Remove with deleteFiles -> goes to recycle folder and records exclusion for (tmdb, 55, movie) only.
    const removed = await removeItem(
      {
        db: app.db,
        library: app.library,
        downloadsService: app.downloadsService,
        settings: app.settings,
      },
      { module: "movies", itemId, deleteFiles: true },
    );
    expect(isListExcluded(app.db, { provider: "tmdb", providerId: "55", type: "movie" })).toBe(true);
    expect(isListExcluded(app.db, { provider: "tmdb", providerId: "55", type: "series" })).toBe(false);

    const repo = createImportListRepository(app.db);
    const list = repo.create({
      name: "Excl",
      source: "tmdb_list",
      externalId: "7",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    const preview = await previewImportList({ db: app.db, settings: app.settings, metadata, list });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.counts.excluded).toBe(1);
      expect(preview.preview.counts.add).toBe(0);
    }

    // Recycle restore removes exclusion so it is eligible again.
    restoreRecycled({ db: app.db, settings: app.settings }, removed?.recycledId ?? 0, () => {
      // No history callback needed for this test.
    });
    expect(isListExcluded(app.db, { provider: "tmdb", providerId: "55", type: "movie" })).toBe(false);

    // Non-file delete records exclusion; POST /undo/:token clears exclusion again.
    const restoredItem = app.library.findItemByProvider("tmdb", "55", "movie");
    const softRemoved = await removeItem(
      {
        db: app.db,
        library: app.library,
        downloadsService: app.downloadsService,
        settings: app.settings,
      },
      { module: "movies", itemId: restoredItem?.id ?? 0, deleteFiles: false },
    );
    expect(isListExcluded(app.db, { provider: "tmdb", providerId: "55", type: "movie" })).toBe(true);
    const undoRes = await app.post(`/undo/${softRemoved?.undoToken ?? ""}`, []);
    expect(flashOf(undoRes)).toContain("Restored");
    expect(isListExcluded(app.db, { provider: "tmdb", providerId: "55", type: "movie" })).toBe(false);
  });

  test("off means off: no lists.sync job until a previewed list is enabled, unregistered when removed", async () => {
    const { db, directory, close } = createTestDatabase("cevarr-lists-job-");
    cleanups.push(close);
    runMigrations(db, loadCoreMigrations());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 456,
          name: "Legacy",
          total_pages: 1,
          items: [{ id: 10, media_type: "movie", title: "Film 10", release_date: "2024-01-01", poster_path: null }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });
    const moduleIds = ALL_MODULES.map(({ id }) => id);
    const { app, scheduler, mediaServers } = createCevarrApp({
      config: loadConfig({ env: { CEVARR_MODULES: moduleIds.join(","), CEVARR_DATA_DIR: directory }, moduleIds }),
      logger: createLogger({ level: "error", sink: discardLogLine }),
      db,
      version: "0.0.0",
      publicDir: path.join(import.meta.dir, "../../public"),
    });
    cleanups.push(async () => {
      mediaServers.stop();
      await scheduler.stop();
    });

    const auth = createAuthService();
    const admin = await auth.createAdmin(db, "admin", "correct-horse");
    const headers = { cookie: `cevarr_session=${admin.sessionId}; cevarr_csrf=${admin.csrfToken}` };
    const post = async (route: string, form: Record<string, string>): Promise<Response> =>
      app.handle(
        new Request(`http://localhost${route}`, {
          method: "POST",
          headers,
          body: new URLSearchParams({ ...form, csrf_token: admin.csrfToken }),
        }),
      );

    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(false);
    expect(db.query("SELECT * FROM job_runs WHERE job_name = ?").all(LIST_SYNC_JOB)).toEqual([]);

    // Disabled list keeps the job absent.
    await post("/settings/lists", { name: "Draft", source: "tmdb_list", externalId: "123", module: "movies" });
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(false);

    // Enabling a previewed list registers the job; deleting it unregisters it immediately.
    const repo = createImportListRepository(db);
    const [saved] = repo.listAll();
    repo.savePreview(saved?.id ?? 0, ["10"]);
    await post(`/settings/lists/${String(saved?.id)}`, {
      name: "Live",
      source: "tmdb_list",
      externalId: "123",
      module: "movies",
      monitored: "on",
      enabled: "on",
    });
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(true);

    // Settings -> Jobs shows a daily schedule ("daily"), not "Manual only".
    const jobsRes = await app.handle(new Request("http://localhost/settings?section=jobs", { headers }));
    const jobsHtml = await jobsRes.text();
    const syncRowMatch = /<tr>[\s\S]*?Sync lists[\s\S]*?<\/tr>/u.exec(jobsHtml);
    expect(syncRowMatch?.[0]).toContain("<td>daily</td>");
    expect(syncRowMatch?.[0]).not.toContain("Manual only");

    await post(`/settings/lists/${String(saved?.id)}/delete`, {});
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(false);

    // Previewing a legacy list already saved enabled with previewed_at = NULL registers lists.sync.
    const legacy = repo.create({
      name: "Legacy Enabled",
      source: "tmdb_list",
      externalId: "456",
      module: "movies",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(false);
    await post("/settings", { key: "metadata.tmdbApiKey", value: "test-key" });
    const previewRes = await post(`/settings/lists/${String(legacy.id)}/preview`, {});
    expect(previewRes.status).toBe(200);
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(true);
  });

  test("retargeting a synced list clears lastSyncedAt, and mid-sync edits/deletes/manual adds stay safe", async () => {
    let entries: readonly TmdbListEntry[] = [movieEntry(10)];
    let onGetList: (() => void) | null = null;
    const metadata = fakeMetadata(async () => {
      onGetList?.();
      await Promise.resolve();
      return { id: "1", name: "Dynamic", truncated: false, entries };
    });
    const app = await bootLibraryApp({ modules: ["movies"], metadata });
    cleanups.push(app.close);
    app.settings.set("metadata.tmdbApiKey", "key");
    const folder = app.library.addRootFolder("movies", "/media/movies");
    const repo = createImportListRepository(app.db);
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const { sources, added } = recordingSources(app);

    // 1. Retargeting a synced list clears lastSyncedAt so the new target uses its first-run preview gate.
    const list = repo.create({
      name: "Target A",
      source: "tmdb_list",
      externalId: "1",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    repo.savePreview(list.id, ["10"]);
    await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources },
      repo.findById(list.id) ?? list,
    );
    expect(repo.findById(list.id)?.lastSyncedAt).not.toBeNull();

    const retargeted = repo.update(list.id, {
      name: "Target B",
      source: "tmdb_list",
      externalId: "2",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: false,
    });
    expect(retargeted?.previewedAt).toBeNull();
    expect(retargeted?.lastSyncedAt).toBeNull();

    repo.savePreview(list.id, ["20"]);
    repo.update(list.id, {
      name: "Target B",
      source: "tmdb_list",
      externalId: "2",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    entries = [movieEntry(20), movieEntry(21)];
    const retargetOutcome = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources },
      repo.findById(list.id) ?? list,
    );
    expect(retargetOutcome).toEqual({ ok: true, added: 1, skipped: 1, capped: 0, failed: 0 });
    expect(added.map((entry) => entry.providerId)).toEqual(["10", "20"]);

    // 2. Retargeting mid-sync during fetch must abort and NOT stamp lastSyncedAt on the new unpreviewed target.
    entries = [movieEntry(30)];
    onGetList = (): void => {
      repo.update(list.id, {
        name: "Target C",
        source: "tmdb_list",
        externalId: "3",
        module: "movies",
        rootFolderId: folder.id,
        qualityProfileId: null,
        monitored: true,
        enabled: false,
      });
    };
    const midFetchOutcome = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources },
      repo.findById(list.id) ?? list,
    );
    onGetList = null;
    expect(midFetchOutcome).toEqual({ ok: false, reason: "This list changed while syncing." });
    expect(repo.findById(list.id)?.lastSyncedAt).toBeNull();

    // 3. Deleting a list mid-sync stops remaining adds without a foreign-key error on list_additions.
    const deletingList = repo.create({
      name: "Will Delete",
      source: "tmdb_list",
      externalId: "4",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    repo.savePreview(deletingList.id, ["40", "41"]);
    entries = [movieEntry(40), movieEntry(41)];
    const seenMidDelete: string[] = [];
    const midDeleteSources: RequestSources = new Map([
      [
        "movies",
        {
          hint: "",
          search: async () => [],
          lookup: async () => null,
          itemId: () => null,
          add: async (providerId) => {
            await Promise.resolve();
            seenMidDelete.push(providerId);
            repo.remove(deletingList.id);
            return { ok: true };
          },
        },
      ],
    ]);
    const midDeleteOutcome = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources: midDeleteSources },
      repo.findById(deletingList.id) ?? deletingList,
    );
    expect(midDeleteOutcome.ok).toBe(true);
    expect(seenMidDelete).toEqual(["40"]);

    // 4. Title deleted (excluded) mid-sync is skipped instead of re-added.
    const exclList = repo.create({
      name: "Mid Exclude",
      source: "tmdb_list",
      externalId: "5",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    repo.savePreview(exclList.id, ["50", "51"]);
    entries = [movieEntry(50), movieEntry(51)];
    const seenMidExcl: string[] = [];
    const midExclSources: RequestSources = new Map([
      [
        "movies",
        {
          hint: "",
          search: async () => [],
          lookup: async () => null,
          itemId: () => null,
          add: async (providerId) => {
            await Promise.resolve();
            seenMidExcl.push(providerId);
            excludeDeletedItem(app.db, { provider: "tmdb", providerId: "51", type: "movie", title: "Film 51" });
            return { ok: true };
          },
        },
      ],
    ]);
    const midExclOutcome = await syncImportList(
      { db: app.db, settings: app.settings, logger, metadata, sources: midExclSources },
      repo.findById(exclList.id) ?? exclList,
    );
    expect(midExclOutcome).toEqual({ ok: true, added: 1, skipped: 1, capped: 0, failed: 0 });
    expect(seenMidExcl).toEqual(["50"]);
  });

  test("turned-off library hides Sync now, keeps lists.sync unregistered, and sync route handles real unmonitored adds, race on edit, and bulk undo", async () => {
    // 1. Turned-off module ("tv" off while "movies" on): TV list stays off the scheduler and hides Sync now.
    const { db, directory, close } = createTestDatabase("cevarr-lists-off-mod-");
    cleanups.push(close);
    runMigrations(db, loadCoreMigrations());
    const {
      app: singleModApp,
      scheduler,
      mediaServers,
    } = createCevarrApp({
      config: loadConfig({ env: { CEVARR_MODULES: "movies", CEVARR_DATA_DIR: directory }, moduleIds: ["movies"] }),
      logger: createLogger({ level: "error", sink: discardLogLine }),
      db,
      version: "0.0.0",
      publicDir: path.join(import.meta.dir, "../../public"),
    });
    cleanups.push(async () => {
      mediaServers.stop();
      await scheduler.stop();
    });
    const auth = createAuthService();
    const admin = await auth.createAdmin(db, "admin", "correct-horse");
    const headers = { cookie: `cevarr_session=${admin.sessionId}; cevarr_csrf=${admin.csrfToken}` };
    const offRepo = createImportListRepository(db);
    const tvList = offRepo.create({
      name: "TV & Shows",
      source: "tmdb_list",
      externalId: "99",
      module: "tv",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    offRepo.savePreview(tvList.id, ["10"]);
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(false);

    const settingsRes = await singleModApp.handle(new Request("http://localhost/settings?section=lists", { headers }));
    const settingsHtml = await settingsRes.text();
    expect(settingsHtml).not.toContain(`/settings/lists/${String(tvList.id)}/sync`);

    const offSyncRes = await singleModApp.handle(
      new Request(`http://localhost/settings/lists/${String(tvList.id)}/sync`, {
        method: "POST",
        headers,
        body: new URLSearchParams({ csrf_token: admin.csrfToken }),
      }),
    );
    expect(flashOf(offSyncRes)).toContain("Its library is turned off.");

    // 2. Real HTTP POST /settings/lists/:id/sync with real movie & series request sources (monitored: false),
    //    mid-prepare manual unmonitored add, overlapping edit race, and bulk delete undo clearing exclusions.
    let onGetMovie: ((id: string) => void) | null = null;
    const realMetadata: MetadataProvider = {
      ...fakeMetadata(async () => ({
        id: "70",
        name: "Mixed",
        truncated: false,
        entries: [
          movieEntry(701),
          movieEntry(702),
          { id: "801", type: "series", title: "Series 801", year: 2024, posterPath: null },
        ],
      })),
      getMovie: async (id) => {
        await Promise.resolve();
        onGetMovie?.(id);
        return {
          id,
          title: `Film ${id}`,
          year: 2024,
          overview: "",
          posterPath: null,
          runtime: 100,
          releaseDate: "2024-01-01",
          studio: "",
          certification: "",
          originalLanguage: "en",
          titles: [],
        };
      },
      getSeries: async (id) => ({
        id,
        name: `Series ${id}`,
        firstAirDate: "2024-01-01",
        overview: "",
        posterPath: null,
        originalLanguage: "en",
        titles: [],
        seasons: [{ seasonNumber: 1, title: "Season 1", overview: "", posterPath: null }],
      }),
      getSeasonEpisodes: async () => [
        {
          seasonNumber: 1,
          episodeNumber: 1,
          title: "Pilot",
          airDate: "2024-01-01",
          overview: "",
          runtime: 45,
          stillPath: null,
        },
      ],
      getSeriesExternalIds: async () => ({ imdbId: null, tvdbId: null }),
    };
    const realApp = await bootLibraryApp({ modules: ["movies", "tv"], metadata: realMetadata });
    cleanups.push(realApp.close);
    realApp.settings.set("metadata.tmdbApiKey", "key");
    const movieFolder = realApp.library.addRootFolder("movies", "/media/movies");
    const tvFolder = realApp.library.addRootFolder("tv", "/media/tv");
    const realRepo = createImportListRepository(realApp.db);

    const movieList = realRepo.create({
      name: 'Unmonitored & "Films"',
      source: "tmdb_list",
      externalId: "70",
      module: "movies",
      rootFolderId: movieFolder.id,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    realRepo.savePreview(movieList.id, ["701", "702"]);
    // Verify attribute escaping on Sync now button escapes & and quotes once without double-escaping.
    const listsPage = await realApp.get("/settings?section=lists");
    expect(listsPage.html).toContain('aria-label="Sync Unmonitored &amp; &quot;Films&quot; now"');
    expect(listsPage.html).not.toContain("&amp;amp;");
    expect(listsPage.html).not.toContain("&amp;quot;");

    onGetMovie = (id): void => {
      if (id === "702") {
        // Simulate someone manually adding Film 702 unmonitored while prepare() is awaiting TMDB.
        const manualId = realApp.addMovie("Film 702 Manual", undefined, false);
        realApp.db.run("UPDATE items SET provider_id = '702', root_folder_id = ? WHERE id = ?", [
          movieFolder.id,
          manualId,
        ]);
      }
    };
    const movieSyncRes = await realApp.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(movieSyncRes.status).toBe(303);
    expect(flashOf(movieSyncRes)).toContain("Added 1 title.");
    const added701 = realApp.library.findItemByProvider("tmdb", "701", "movie");
    const manual702 = realApp.library.findItemByProvider("tmdb", "702", "movie");
    expect(added701?.monitor).toBe(false);
    expect(manual702?.monitor).toBe(false);
    expect(realApp.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM list_additions").get()?.c).toBe(1);

    const tvRealList = realRepo.create({
      name: "Unmonitored Shows",
      source: "tmdb_list",
      externalId: "70",
      module: "tv",
      rootFolderId: tvFolder.id,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    realRepo.savePreview(tvRealList.id, ["801"]);
    const tvSyncRes = await realApp.post(`/settings/lists/${String(tvRealList.id)}/sync`, []);
    expect(tvSyncRes.status).toBe(303);
    expect(flashOf(tvSyncRes)).toContain("Added 1 title.");
    const added801 = realApp.library.findItemByProvider("tmdb", "801", "series");
    expect(added801?.monitor).toBe(false);

    // Bulk delete records exclusions and bulk undo removes them.
    const bulkDeleteRes = await realApp.post("/movies/delete-selected/confirm", [
      ["items", [added701?.id ?? 0, manual702?.id ?? 0].join(",")],
    ]);
    expect(isListExcluded(realApp.db, { provider: "tmdb", providerId: "701", type: "movie" })).toBe(true);
    expect(isListExcluded(realApp.db, { provider: "tmdb", providerId: "702", type: "movie" })).toBe(true);
    const bulkUndoHref = undoPath(bulkDeleteRes);
    expect(bulkUndoHref).not.toBeNull();
    await realApp.post(bulkUndoHref ?? "/undo/missing", []);
    expect(isListExcluded(realApp.db, { provider: "tmdb", providerId: "701", type: "movie" })).toBe(false);
    expect(isListExcluded(realApp.db, { provider: "tmdb", providerId: "702", type: "movie" })).toBe(false);

    // Overlapping edit race across await request.formData() cannot save enabled=1 with previewed_at=NULL.
    const raceList = realRepo.create({
      name: "Race Edit",
      source: "tmdb_list",
      externalId: "123",
      module: "movies",
      rootFolderId: movieFolder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: false,
    });
    realRepo.savePreview(raceList.id, ["701"]);
    const racingRequest = new Request(`http://localhost/settings/lists/${String(raceList.id)}`, {
      method: "POST",
      body: new URLSearchParams({
        name: "Race Edit",
        source: "tmdb_list",
        externalId: "123",
        module: "movies",
        rootFolderId: String(movieFolder.id),
        enabled: "on",
      }),
    });
    const origFormData = racingRequest.formData.bind(racingRequest);
    racingRequest.formData = async (): ReturnType<Request["formData"]> => {
      realRepo.update(raceList.id, {
        name: "Race Edit",
        source: "tmdb_list",
        externalId: "999",
        module: "movies",
        rootFolderId: movieFolder.id,
        qualityProfileId: null,
        monitored: true,
        enabled: false,
      });
      const formData = await origFormData();
      return formData;
    };
    const raceEditRes = await realApp.app.handle(racingRequest);
    expect(flashOf(raceEditRes)).toContain("Preview this list before switching it on.");
    const afterRace = realRepo.findById(raceList.id);
    expect(afterRace?.enabled).toBe(false);
    expect(afterRace?.previewedAt).toBeNull();
  });

  test("refuses creating an enabled list, and aborts/skips mid-prepare disable, delete, or exclusion", async () => {
    let onGetMovie: ((id: string) => void) | null = null;
    const metadata: MetadataProvider = {
      ...fakeMetadata(async () => ({
        id: "91",
        name: "MidPrepare",
        truncated: false,
        entries: [movieEntry(901), movieEntry(902)],
      })),
      getMovie: async (id) => {
        await Promise.resolve();
        onGetMovie?.(id);
        return {
          id,
          title: `Film ${id}`,
          year: 2024,
          overview: "",
          posterPath: null,
          runtime: 100,
          releaseDate: "2024-01-01",
          studio: "",
          certification: "",
          originalLanguage: "en",
          titles: [],
        };
      },
    };
    const app = await bootLibraryApp({ modules: ["movies"], metadata });
    cleanups.push(app.close);
    app.settings.set("metadata.tmdbApiKey", "key");
    const folder = app.library.addRootFolder("movies", "/media/movies");
    const repo = createImportListRepository(app.db);

    // Creating a new list already enabled is refused.
    const enabledCreate = await app.post("/settings/lists", [
      ["name", "Too Early"],
      ["source", "tmdb_list"],
      ["externalId", "91"],
      ["module", "movies"],
      ["rootFolderId", String(folder.id)],
      ["enabled", "on"],
    ]);
    expect(flashOf(enabledCreate)).toContain("Save the list disabled and preview it before switching it on.");
    expect(repo.listAll()).toEqual([]);

    // 1. Disabling the list mid-prepare stops saving 901 and skips 902 without stamping lastSyncedAt.
    const disableList = repo.create({
      name: "Mid Disable",
      source: "tmdb_list",
      externalId: "91",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    repo.savePreview(disableList.id, ["901", "902"]);
    onGetMovie = (id): void => {
      if (id === "901") {
        repo.update(disableList.id, {
          name: "Mid Disable",
          source: "tmdb_list",
          externalId: "91",
          module: "movies",
          rootFolderId: folder.id,
          qualityProfileId: null,
          monitored: true,
          enabled: false,
        });
      }
    };
    await app.post(`/settings/lists/${String(disableList.id)}/sync`, []);
    expect(app.library.findItemByProvider("tmdb", "901", "movie")).toBeNull();
    expect(app.library.findItemByProvider("tmdb", "902", "movie")).toBeNull();
    expect(repo.findById(disableList.id)?.lastSyncedAt).toBeNull();

    // 2. Deleting the list mid-prepare stops saving 901 cleanly.
    const deleteList = repo.create({
      name: "Mid Delete",
      source: "tmdb_list",
      externalId: "92",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: true,
    });
    repo.savePreview(deleteList.id, ["901"]);
    onGetMovie = (id): void => {
      if (id === "901") {
        repo.remove(deleteList.id);
      }
    };
    await app.post(`/settings/lists/${String(deleteList.id)}/sync`, []);
    expect(app.library.findItemByProvider("tmdb", "901", "movie")).toBeNull();

    // 3. Excluding 901 mid-prepare skips 901 and still adds 902.
    const exclList = repo.create({
      name: "Mid Exclude Prepare",
      source: "tmdb_list",
      externalId: "93",
      module: "movies",
      rootFolderId: folder.id,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    repo.savePreview(exclList.id, ["901", "902"]);
    onGetMovie = (id): void => {
      if (id === "901") {
        excludeDeletedItem(app.db, { provider: "tmdb", providerId: "901", type: "movie", title: "Film 901" });
      }
    };
    const exclRes = await app.post(`/settings/lists/${String(exclList.id)}/sync`, []);
    expect(flashOf(exclRes)).toContain("Added 1 title.");
    expect(app.library.findItemByProvider("tmdb", "901", "movie")).toBeNull();
    expect(app.library.findItemByProvider("tmdb", "902", "movie")).not.toBeNull();
  });

  test("daily job waits for an in-flight manual sync and enforces the shared 20/day cap across two lists", async () => {
    // Part 1: syncAllEnabledLists waits for an in-flight manual syncImportList instead of returning listsChecked: 0.
    const { promise: manualGate, resolve: releaseManual } = Promise.withResolvers<null>();
    let fetchCalls = 0;
    const waitMeta: MetadataProvider = {
      ...fakeMetadata(async () => ({ id: "1", name: "Unused", truncated: false, entries: [] })),
      getList: async (id) => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          await manualGate;
        }
        return {
          id,
          name: `List ${id}`,
          truncated: false,
          entries: [movieEntry(id === "1" ? 101 : 202)],
        };
      },
    };
    const waitApp = await bootLibraryApp({ modules: ["movies"], metadata: waitMeta });
    cleanups.push(waitApp.close);
    waitApp.settings.set("metadata.tmdbApiKey", "key");
    const waitFolder = waitApp.library.addRootFolder("movies", "/media/movies");
    const waitRepo = createImportListRepository(waitApp.db);
    const listA = waitRepo.create({
      name: "List A",
      source: "tmdb_list",
      externalId: "1",
      module: "movies",
      rootFolderId: waitFolder.id,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    const listB = waitRepo.create({
      name: "List B",
      source: "tmdb_list",
      externalId: "2",
      module: "movies",
      rootFolderId: waitFolder.id,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    waitRepo.savePreview(listA.id, ["101"]);
    waitRepo.savePreview(listB.id, ["202"]);
    const { sources: waitSources } = recordingSources(waitApp);
    const logger = createLogger({ level: "error", sink: discardLogLine });

    const manualPromise = syncImportList(
      { db: waitApp.db, settings: waitApp.settings, logger, metadata: waitMeta, sources: waitSources },
      waitRepo.findById(listA.id) ?? listA,
    );
    const allPromise = syncAllEnabledLists({
      db: waitApp.db,
      settings: waitApp.settings,
      logger,
      metadata: waitMeta,
      sources: waitSources,
    });
    releaseManual(null);
    const [manualOutcome, allStats] = await Promise.all([manualPromise, allPromise]);
    expect(manualOutcome).toEqual({ ok: true, added: 1, skipped: 0, capped: 0, failed: 0 });
    expect(allStats).toEqual({ listsChecked: 2, added: 1, skipped: 1, capped: 0, errors: 0 });
    expect(waitApp.library.findItemByProvider("tmdb", "101", "movie")).not.toBeNull();
    expect(waitApp.library.findItemByProvider("tmdb", "202", "movie")).not.toBeNull();

    // Part 2: Running lists.sync through the real app scheduler shares the 20/day cap across two post-first-run lists.
    const { db, directory, close } = createTestDatabase("cevarr-lists-sched-cap-");
    cleanups.push(close);
    runMigrations(db, loadCoreMigrations());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        ({ url } = input);
      }
      if (url.includes("/list/1001")) {
        const items = Array.from({ length: 12 }, (_, idx) => ({
          id: 10_000 + idx,
          media_type: "movie",
          title: `Batch A ${String(idx)}`,
          release_date: "2024-01-01",
          poster_path: null,
        }));
        return Response.json({ id: 1001, name: "Batch A", total_pages: 1, items });
      }
      if (url.includes("/list/1002")) {
        const items = Array.from({ length: 12 }, (_, idx) => ({
          id: 20_000 + idx,
          media_type: "movie",
          title: `Batch B ${String(idx)}`,
          release_date: "2024-01-01",
          poster_path: null,
        }));
        return Response.json({ id: 1002, name: "Batch B", total_pages: 1, items });
      }
      const match = /\/movie\/(?<id>\d+)/u.exec(url);
      const movieId = match?.groups?.id ?? "1";
      return Response.json({
        id: Number(movieId),
        title: `Movie ${movieId}`,
        release_date: "2024-01-01",
        overview: "",
        poster_path: null,
        runtime: 100,
        original_language: "en",
      });
    }) as unknown as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });

    const { app, scheduler, mediaServers } = createCevarrApp({
      config: loadConfig({ env: { CEVARR_MODULES: "movies", CEVARR_DATA_DIR: directory }, moduleIds: ["movies"] }),
      logger,
      db,
      version: "0.0.0",
      publicDir: path.join(import.meta.dir, "../../public"),
    });
    cleanups.push(async () => {
      mediaServers.stop();
      await scheduler.stop();
    });
    const auth = createAuthService();
    const admin = await auth.createAdmin(db, "admin", "correct-horse");
    const headers = { cookie: `cevarr_session=${admin.sessionId}; cevarr_csrf=${admin.csrfToken}` };
    const post = async (route: string, form: Record<string, string>): Promise<Response> =>
      app.handle(
        new Request(`http://localhost${route}`, {
          method: "POST",
          headers,
          body: new URLSearchParams({ ...form, csrf_token: admin.csrfToken }),
        }),
      );
    await post("/settings", { key: "metadata.tmdbApiKey", value: "test-key" });
    db.query("INSERT INTO root_folders (module, path, created_at) VALUES ('movies', '/media/movies', '')").run();
    const schedRepo = createImportListRepository(db);
    const s1 = schedRepo.create({
      name: "Cap A",
      source: "tmdb_list",
      externalId: "1001",
      module: "movies",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    const s2 = schedRepo.create({
      name: "Cap B",
      source: "tmdb_list",
      externalId: "1002",
      module: "movies",
      rootFolderId: null,
      qualityProfileId: null,
      monitored: false,
      enabled: true,
    });
    schedRepo.savePreview(s1.id, []);
    schedRepo.savePreview(s2.id, []);
    schedRepo.markSynced(s1.id, "2026-01-01T00:00:00.000Z");
    schedRepo.markSynced(s2.id, "2026-01-01T00:00:00.000Z");
    // Re-save s1 to register lists.sync via onListsChanged, then run the job via Settings -> Jobs.
    await post(`/settings/lists/${String(s1.id)}`, {
      name: "Cap A",
      source: "tmdb_list",
      externalId: "1001",
      module: "movies",
      enabled: "on",
    });
    expect(scheduler.list().some((job) => job.name === LIST_SYNC_JOB)).toBe(true);

    const runRes = await post(`/settings/jobs/${LIST_SYNC_JOB}/run`, {});
    expect(runRes.status).toBe(303);
    // Wait for background job execution triggered by POST /settings/jobs/:name/run to finish.
    for (let i = 0; i < 100 && scheduler.listRuns({ jobName: LIST_SYNC_JOB })[0]?.status !== "success"; i += 1) {
      // eslint-disable-next-line eslint/no-await-in-loop -- polls short in-memory test job completion
      await Bun.sleep(10);
    }
    const [jobRun] = scheduler.listRuns({ jobName: LIST_SYNC_JOB });
    expect(jobRun?.status).toBe("success");
    expect(jobRun?.stats).toEqual({ listsChecked: 2, added: DAILY_ADD_LIMIT, skipped: 0, capped: 4, errors: 0 });
    expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM items WHERE module = 'movies'").get()?.c).toBe(
      DAILY_ADD_LIMIT,
    );
  });
});
