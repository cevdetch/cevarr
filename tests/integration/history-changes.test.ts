/* eslint-disable import/max-dependencies -- the page and the undo route compose the core services */
import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import type { DownloadRepository } from "../../src/core/downloads/types";
import { createReleasesRepository } from "../../src/core/releases";
import type { ReleasesRepository } from "../../src/core/releases";
import { recentlyDeletedPage } from "../../src/ui/routes/recently-deleted";
import { createLibraryRepository } from "../../src/core/library/repository";
import type { ItemRow, LibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { createSettingsService } from "../../src/core/settings";
import { APP_SETTINGS } from "../../src/core";
import { registerSnapshot } from "../../src/core/undo";
import type { UndoSnapshot } from "../../src/core/undo";
import { historyDetails } from "../../src/ui/history-details";
import { historyPage } from "../../src/ui/routes/history";
import { withUndoRoutes } from "../../src/ui/routes/undo-routes";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

interface Row {
  readonly itemId: number | null;
  readonly type: string;
  readonly details: string;
}

interface Booted {
  readonly library: LibraryRepository;
  readonly undo: (snapshot: UndoSnapshot) => Promise<void>;
  readonly rows: () => Row[];
  readonly page: (query?: string) => string;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly offered: () => string;
}

function boot(): Booted {
  const { db, close } = createTestDatabase("cevarr-history-changes-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const app = withUndoRoutes(new Elysia(), {
    db,
    logger,
    settings,
    downloadsService: { restore: async () => "gone" as const },
  });
  return {
    library,
    downloads,
    releases: createReleasesRepository(db),
    offered(): string {
      return recentlyDeletedPage({ db, settings, timezone: () => "UTC" }).body;
    },
    async undo(snapshot: UndoSnapshot): Promise<void> {
      await app.handle(
        new Request(`http://localhost/undo/${registerSnapshot(snapshot)}`, { method: "POST" }),
      );
    },
    rows(): Row[] {
      return downloads.listHistory().map((row) => ({
        itemId: row.itemId,
        type: row.eventType,
        details: historyDetails(row, ""),
      }));
    },
    page(query = ""): string {
      return historyPage({
        db,
        logger,
        timezone: () => "UTC",
        searchParams: new URLSearchParams(query),
      }).body;
    },
  };
}

function addMovie(library: LibraryRepository, title: string, providerId: string): ItemRow {
  return library.upsertItem({
    module: "movies",
    type: "movie",
    title,
    sortTitle: title,
    year: 2000,
    overview: "",
    posterPath: "",
    rootFolderId: null,
    provider: "tmdb",
    providerId,
    folderPath: `/media/${providerId}`,
    monitor: false,
  });
}

describe("history of undone changes", () => {
  test("a monitoring change of one item names it and links to it", async () => {
    const app = boot();
    const item = addMovie(app.library, "Fish & <Chips>", "1");

    await app.undo({ kind: "monitor", module: "movies", previous: new Map([[item.id, true]]) });

    expect(app.rows()).toEqual([
      {
        itemId: item.id,
        type: "undone",
        details: "Undid a monitoring change for “Fish & <Chips>”",
      },
    ]);
    const page = app.page();
    expect(page).toContain(`href="/movies/${String(item.id)}"`);
    expect(page).toContain("Fish &amp; &lt;Chips&gt;");
    expect(page).not.toContain("<Chips>");
  });

  test("a bulk change is one row", async () => {
    const app = boot();
    const first = addMovie(app.library, "First", "1");
    const second = addMovie(app.library, "Second", "2");

    await app.undo({
      kind: "monitor",
      module: "movies",
      previous: new Map([
        [first.id, true],
        [second.id, true],
      ]),
    });

    expect(app.rows()).toEqual([
      { itemId: null, type: "undone", details: "Undid a monitoring change for 2 items" },
    ]);
  });

  test("a restored root folder is named and can be filtered", async () => {
    const app = boot();

    await app.undo({
      kind: "rootFolder",
      folder: { id: 1, module: "movies", path: "/media/films", createdAt: "" },
    });

    expect(app.rows()[0]?.details).toBe("Undid the removal of the root folder “/media/films”");
    expect(app.page("event=undone")).toContain("/media/films");
    expect(app.page("event=removed")).not.toContain("/media/films");
    expect(app.page("title=films")).toContain("/media/films");
  });

  test("an undo that did nothing is not recorded", async () => {
    const app = boot();

    await app.undo({
      kind: "download",
      downloadId: 99,
      releaseTitle: "Gone.Release",
      previousStatus: "downloading",
      action: "removed",
    });

    expect(app.rows()).toEqual([]);
  });

  test("the event filter offers removals, unlinks and undos", () => {
    const page = boot().page();
    for (const value of ["removed", "file_unlinked", "undone"]) {
      expect(page).toContain(`value="${value}"`);
    }
  });
});

describe("what Undo history offers", () => {
  test("an unblock reads as one and is offered until the release is blocked again", () => {
    const app = boot();
    const entry = { itemId: null, releaseTitle: "Fish.<Chips>", indexerId: null, reason: "Bad" };
    registerSnapshot({ kind: "blocklist", entries: [entry] });

    expect(app.offered()).toContain("unblocked release");
    expect(app.offered()).toContain("Block again");
    expect(app.offered()).toContain("Fish.&lt;Chips&gt;");

    app.releases.addToBlocklist(entry);

    expect(app.offered()).not.toContain("Fish.&lt;Chips&gt;");
  });

  test("a change to a download that has been imported since is not offered", () => {
    const app = boot();
    const client = app.downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:1",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = app.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Moved.On",
      clientId: "moved-on",
      category: "movies",
      status: "paused",
      size: 0,
    });
    registerSnapshot({
      kind: "download",
      downloadId: download.id,
      releaseTitle: download.releaseTitle,
      previousStatus: "downloading",
      action: "paused",
    });
    expect(app.offered()).toContain("Moved.On");

    app.downloads.updateDownload(download.id, { status: "imported" });

    expect(app.offered()).not.toContain("Moved.On");
  });

  test("a monitoring change that is already back as it was is not offered", () => {
    const app = boot();
    const item = addMovie(app.library, "Film", "1");
    registerSnapshot({ kind: "monitor", module: "movies", previous: new Map([[item.id, true]]) });
    expect(app.offered()).toContain("movies monitoring");

    app.library.updateItemMonitor(item.id, true);

    expect(app.offered()).not.toContain("movies monitoring");
  });
});
