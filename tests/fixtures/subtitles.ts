/* eslint-disable import/max-dependencies -- the fixture builds a library with the core services */
import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createImportPipeline,
  createLibraryRepository,
  createLogger,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type {
  DownloadRepository,
  ImportPipeline,
  LibraryRepository,
  Logger,
  SettingsService,
} from "../../src/core";
import type { PublishEvent } from "../../src/core/modules";
import type {
  OpenSubtitlesClient,
  OpenSubtitlesState,
  SubtitleSearchRequest,
} from "../../src/modules/subtitles/opensubtitles-types";
import { SETTING_KEYS, SUBTITLE_SETTINGS } from "../../src/modules/subtitles/settings";
import type { SubtitleCandidate } from "../../src/modules/subtitles/types";
import { createTestDatabase } from "./database";
import type { TestDatabase } from "./database";
import { discardLogLine } from "./logs";
import { loadCoreMigrations } from "./migrations";

export const RELEASE = "Arrival.2020.1080p.WEB-DL.x264-GRP";

export function subtitleBody(line: string): string {
  return `1\n00:00:01,000 --> 00:00:02,000\n${line}\n`;
}

/** A TMDB-like id that is the same for the same title; none for an empty title. */
export function providerIdFor(title: string): string {
  let id = 0;
  for (const character of title) {
    id = (id * 31 + (character.codePointAt(0) ?? 0)) % 1_000_000;
  }
  return title === "" ? "" : String(id + 1);
}

export interface FakeProvider extends OpenSubtitlesClient {
  readonly searches: SubtitleSearchRequest[];
  readonly downloads: string[];
  results: SubtitleCandidate[];
  /** Replaces the delivered file; may write to disk or throw first. */
  onDownload: (fileId: string) => string;
  status: OpenSubtitlesState;
}

export function candidate(overrides: Partial<SubtitleCandidate> = {}): SubtitleCandidate {
  return {
    provider: "opensubtitles",
    fileId: "1",
    language: "en",
    forced: false,
    hearingImpaired: false,
    aiTranslated: false,
    machineTranslated: false,
    fileCount: 1,
    season: null,
    episode: null,
    releaseName: RELEASE,
    hashMatch: false,
    downloadCount: 1,
    url: "",
    ...overrides,
  };
}

export function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = {
    id: "opensubtitles",
    name: "OpenSubtitles",
    enabled: () => provider.status.status !== "notConfigured",
    searches: [],
    downloads: [],
    results: [candidate()],
    onDownload: () => subtitleBody("Downloaded"),
    status: { status: "ready", remaining: null },
    // eslint-disable-next-line eslint/require-await -- the provider is asynchronous
    async search(request) {
      provider.searches.push(request);
      return provider.results;
    },
    // eslint-disable-next-line eslint/require-await -- the provider is asynchronous
    async download(fileId, sending) {
      sending?.();
      provider.downloads.push(fileId);
      const text = provider.onDownload(fileId);
      return { bytes: new TextEncoder().encode(text), remaining: null, resetAt: null };
    },
    async testLogin() {
      // Accepts every account.
    },
    state: () => provider.status,
  };
  return provider;
}

export interface SubtitleLibrary extends TestDatabase {
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly importPipeline: ImportPipeline;
  readonly addMovie: (title: string) => number;
  /** Imports a release for the item and returns the path of the library file. */
  readonly importVideo: (itemId: number, release?: string) => Promise<string>;
  /** Imports a folder holding these files and returns the folder. */
  readonly importFolder: (
    itemId: number,
    release: string,
    files: Readonly<Record<string, string>>,
  ) => Promise<string>;
  readonly wishLanguages: (...languages: string[]) => void;
}

export function videoOf(db: Database, itemId: number): { id: number; path: string } {
  const row = db
    .query<{ id: number; path: string }, [number]>(
      "SELECT id, path FROM media_files WHERE item_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(itemId);
  if (row === null) {
    throw new Error("expected a library file");
  }
  return row;
}

/** A migrated database with a library, an import pipeline and the module settings. */
export function createSubtitleLibrary(publish?: PublishEvent): SubtitleLibrary {
  const database = createTestDatabase("cevarr-subtitles-");
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, [...APP_SETTINGS, ...SUBTITLE_SETTINGS]);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    ...(publish === undefined ? {} : { publish }),
  });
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
  const root = library.addRootFolder("movies", path.join(directory, "movies"));
  let sources = 0;

  function addMovie(title: string): number {
    return library.upsertItem({
      module: "movies",
      type: "movie",
      title,
      sortTitle: title,
      year: 2020,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: providerIdFor(title),
      monitor: true,
      rootFolderId: root.id,
      folderPath: "",
    }).id;
  }

  async function importFolder(
    itemId: number,
    release: string,
    files: Readonly<Record<string, string>>,
  ): Promise<string> {
    const download = downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: release,
      clientId: `${release}-${String(sources)}`,
      category: "",
      status: "completed",
      size: 0,
    });
    sources += 1;
    const folder = path.join(directory, "downloads", String(sources));
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(folder, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    await importPipeline.importDownload(download.id, { sourcePath: folder });
    return folder;
  }

  async function importVideo(itemId: number, release: string = RELEASE): Promise<string> {
    await importFolder(itemId, release, {
      [`${release}.mkv`]: `${release} ${String(sources + 1)}`,
    });
    return videoOf(db, itemId).path;
  }

  function wishLanguages(...languages: string[]): void {
    settings.set(
      SETTING_KEYS.languages,
      JSON.stringify(languages.map((language) => ({ language, variant: "normal" }))),
    );
  }

  return {
    ...database,
    logger,
    settings,
    library,
    downloads,
    importPipeline,
    addMovie,
    importVideo,
    importFolder,
    wishLanguages,
  };
}

export function sidecar(videoPath: string, tags: string): string {
  const { dir, name } = path.parse(videoPath);
  return path.join(dir, `${name}.${tags}.srt`);
}
