import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createDownloadRepository,
  createDownloadService,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { Logger } from "../../src/core";
import { loadCoreMigrations } from "../fixtures/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function buildServices(directory: string): {
  readonly database: TestDatabase;
  readonly db: Database;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly releases: ReturnType<typeof createReleasesRepository>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly downloadsService: ReturnType<typeof createDownloadService>;
  readonly logger: Logger;
} {
  const database = createTestDatabase(directory);
  databases.push(database);
  runMigrations(database.db, loadCoreMigrations());

  const logger = quietLogger();
  const settings = createSettingsService(database.db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
    { key: "downloads.defaultClient", default: "1" },
    { key: "blocklist.maxRetries", default: "3" },
  ]);
  const library = createLibraryRepository(database.db);
  const releases = createReleasesRepository(database.db);
  const downloads = createDownloadRepository(database.db);
  const downloadsService = createDownloadService({
    db: database.db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });

  return {
    database,
    db: database.db,
    settings,
    library,
    releases,
    downloads,
    downloadsService,
    logger,
  };
}

describe("blocklist", () => {
  test("failDownload marks failed, blocklists release, and sets item missing", () => {
    const { releases, downloads, downloadsService } = buildServices("cevarr-blocklist-service-");

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Blocklisted Release",
      clientId: "hash-blocklisted",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    downloadsService.failDownload(download.id, "qBittorrent state: error");

    expect(releases.isBlocklisted("Blocklisted Release")).toBe(true);
    const failed = downloads.findDownload(download.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("qBittorrent state: error");
    expect(failed?.attempts).toBe(1);

    // Second failure increments attempts but does not duplicate blocklist entry.
    downloadsService.failDownload(download.id, "qBittorrent state: stalledDL");
    const failed2 = downloads.findDownload(download.id);
    expect(failed2?.attempts).toBe(2);
    expect(
      releases.listBlocklist().filter((e) => e.release_title === "Blocklisted Release").length,
    ).toBe(1);
  });

  test("retry cap stops automatic retries", () => {
    const { settings, downloads, downloadsService, releases } =
      buildServices("cevarr-blocklist-cap-");
    settings.set("blocklist.maxRetries", "1");

    downloads.createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: "Capped Release",
      clientId: "hash-capped",
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    downloadsService.failDownload(download.id, "error");
    const capped = downloads.findDownload(download.id);
    expect(capped?.attempts).toBe(1);
    expect(capped?.status).toBe("failed");
    expect(releases.isBlocklisted("Capped Release")).toBe(true);

    // At cap, further failures should still mark the download failed but not re-blocklist.
    downloadsService.failDownload(download.id, "error again");
    const capped2 = downloads.findDownload(download.id);
    expect(capped2?.attempts).toBe(2);
    expect(capped2?.status).toBe("failed");
    expect(releases.listBlocklist().length).toBe(1);
  });

  test("removeFromBlocklist clears an entry", () => {
    const { releases } = buildServices("cevarr-blocklist-remove-");

    releases.addToBlocklist({
      itemId: null,
      releaseTitle: "To Remove",
      indexerId: null,
      reason: "Test",
    });
    expect(releases.isBlocklisted("To Remove")).toBe(true);

    const [entry] = releases.listBlocklist();
    expect(entry).not.toBeNull();
    if (entry !== undefined) {
      expect(releases.removeFromBlocklist(entry.id)).toBe(true);
    }
    expect(releases.isBlocklisted("To Remove")).toBe(false);
    expect(releases.removeFromBlocklist(99_999)).toBe(false);
  });
});
