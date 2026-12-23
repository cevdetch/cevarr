/* eslint-disable import/max-dependencies -- the import runs over the real services */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { startFakeClient } from "../fixtures/download-client";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const HASH = "a".repeat(40);
const RELEASE = "Film.2020.1080p.WEB-GROUP";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- the client stops before its database closes
    await cleanup();
  }
});

/** Imports a finished download by hand from a folder below the downloads. */
async function importFrom(
  folder: string,
  { removeTorrent, progress = 1 }: { readonly removeTorrent: boolean; readonly progress?: number },
): Promise<{ readonly status?: string; readonly deleted: string[]; readonly sourceKept: boolean }> {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-manual-import-"));
  cleanups.push(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const client = startFakeClient();
  cleanups.push(client.stop);
  const { db, close } = createTestDatabase("cevarr-manual-import-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());

  const root = path.join(directory, "downloads");
  const source = path.join(root, folder, "Film.2020.1080p.mkv");
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, "film");
  client.torrents.set(HASH, {
    hash: HASH,
    name: RELEASE,
    state: progress < 1 ? "downloading" : "stalledUP",
    progress,
    save_path: "/downloads",
    content_path: `/downloads/${RELEASE}`,
  });

  const settings = createSettingsService(db, APP_SETTINGS);
  settings.set("imports.removeTorrentAfterImport", String(removeTorrent));
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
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
    rootFolderId: library.addRootFolder("movies", path.join(directory, "library")).id,
    folderPath: "",
    status: "downloading",
  });
  const { id: downloadClientId } = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [{ remote: "/downloads", local: root }],
    enabled: true,
  });
  const { id } = downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId,
    releaseTitle: RELEASE,
    clientId: HASH,
    category: "movies",
    status: "completed",
    size: 0,
  });
  const service = createDownloadService({
    db,
    downloads,
    library,
    releases: createReleasesRepository(db),
    settings,
    logger: createLogger({ level: "error", sink: discardLogLine }),
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
  });

  await service.importDownload(id, { sourcePath: path.dirname(source) });

  return {
    status: downloads.findDownload(id)?.status,
    deleted: client.deleted,
    sourceKept: existsSync(source),
  };
}

test("a manual import removes the torrent when the setting is on", async () => {
  expect(await importFrom(RELEASE, { removeTorrent: true })).toEqual({
    status: "imported",
    deleted: [HASH],
    sourceKept: false,
  });
});

test.each([
  { when: "the setting is off", folder: RELEASE, options: { removeTorrent: false } },
  { when: "the files are not the torrent's", folder: "Other", options: { removeTorrent: true } },
  {
    when: "the torrent is not complete",
    folder: RELEASE,
    options: { removeTorrent: true, progress: 0.5 },
  },
])("a manual import keeps the torrent and the files when $when", async ({ folder, options }) => {
  expect(await importFrom(folder, options)).toEqual({
    status: "imported",
    deleted: [],
    sourceKept: true,
  });
});
