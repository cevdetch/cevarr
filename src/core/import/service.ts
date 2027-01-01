/* eslint-disable import/max-dependencies -- import pipeline composes library, downloads, naming and the TVDB overlay */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import type { ItemRow, LibraryRepository } from "../library/repository";
import { createVersionsRepository } from "../library/versions";
import type { ParsedRelease } from "../releases/types";
import { countedIn } from "../releases/numbered-episodes";
import { parseRelease } from "../releases/parser";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import type { ImportMode } from "./types";
import type { SettingsService } from "../settings";
import type { Logger } from "../logging";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";
import { linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import type { AlbumChoice, AlbumImporter } from "./audio/album";
import { planWithBooks } from "./books/importer";
import type { BookImporter } from "./books/importer";
import { planPlacements } from "./planner";
import type { PlacementPlan } from "./planner";
import { readFileLanguages } from "./file-languages";
import { openRecycle } from "../library/recycle";
import { withoutSkippedEpisodes } from "../library/part-removal-history";
import { finishReplacementSwap, splitReplacedWorse } from "../releases/replacement-requests";
import { executePlan, isTemporaryFile } from "./executor";
import type { ImportFs } from "./executor";
import { BetterFilesError, worsePlacements } from "./worse-files";
import { besideKeptFiles, isPresent, replaceRule } from "./replaceable";
import { createMediaFilesRepository } from "./repository";

export interface ImportFileCandidate {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly parsed: ParsedRelease;
  readonly season: number | null;
  readonly episode: number | null;
}

export interface ImportedFile {
  readonly mediaFileId: number;
  readonly path: string;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
  readonly episodeIds: readonly number[];
}

export interface ImportResult {
  readonly downloadId: number;
  readonly itemId: number;
  readonly module: string;
  readonly mode: ImportMode;
  readonly files: readonly ImportedFile[];
  /** Source video files the import placed from (for post-import cleanup). */
  readonly sourceFiles: readonly string[];
  /** Files not taken because what is on disk is better. */
  readonly leftOut: number;
}

export interface ImportSettings {
  readonly mode: ImportMode;
  readonly template: string | null;
  readonly videoExtensions: readonly string[];
}

export interface ImportPipeline {
  readonly importDownload: (
    downloadId: number,
    options: {
      readonly sourcePath: string;
      readonly mode?: ImportMode | null;
      readonly template?: string | null;
      /** How the admin gave the files of an album to its tracks. */
      readonly choice?: AlbumChoice;
      /** Take files that are worse than those on disk too. */
      readonly replaceBetter?: boolean;
      /** Refuse rather than leave worse files out, so that the admin can be asked. */
      readonly askFirst?: boolean;
      /** Books only: import although the files may not be this book. */
      readonly confirmed?: boolean;
    },
  ) => Promise<ImportResult>;
  /**
   * Remove the unfinished files that imports cut off by a restart left in the
   * root folders. No import runs meanwhile, so none is still being written.
   */
  readonly removeLeftovers: () => Promise<readonly string[]>;
  /** Reads and matches the files of albums; absent where music is not set up. */
  readonly albums?: AlbumImporter;
}

const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"];

const EXTRA_WORDS = new Set(["extras", "extra", "featurette", "featurettes", "trailer", "trailers"]);

function isVideoFile(name: string, videoExtensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return videoExtensions.some((extension) => lower.endsWith(extension));
}

function wordsOf(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== "");
}

/**
 * Samples and extras are recognised by whole words that are not part of the
 * item's own title, so "Extraction" and "Trailer Park Boys" still import. A
 * file with episode coordinates is an episode whatever its title says.
 */
export function isSampleOrExtra(name: string, parsed: ParsedRelease, itemTitle: string): boolean {
  const titleWords = new Set(wordsOf(itemTitle));
  const words = wordsOf(name);
  if (words.includes("sample") && !titleWords.has("sample")) {
    return true;
  }
  if (parsed.season !== null && parsed.episode !== null) {
    return false;
  }
  return (
    words.some((word) => EXTRA_WORDS.has(word) && !titleWords.has(word)) ||
    words.join(" ").includes("behind the scenes")
  );
}

function readDirectoryRecursively(directory: string): string[] {
  try {
    const rootStat = statSync(directory);
    if (rootStat.isFile()) {
      return [directory];
    }
  } catch {
    return [];
  }

  const entries: string[] = [];
  let items: string[];
  try {
    items = readdirSync(directory, { withFileTypes: true }).map((entry) => entry.name);
  } catch {
    return [];
  }

  for (const name of items) {
    const fullPath = directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
    try {
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        const nested = readDirectoryRecursively(fullPath);
        for (const nestedPath of nested) {
          entries.push(nestedPath);
        }
      } else if (stat.isFile()) {
        entries.push(fullPath);
      }
    } catch {
      // Skip entries that cannot be stat'ed.
    }
  }

  return entries;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size ?? 0;
  } catch {
    return 0;
  }
}

function fileName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

function parseModule(module: string): LibraryModule {
  if (isLibraryModule(module)) {
    return module;
  }
  throw new Error(`Unknown module "${module}"`);
}

function resolveImportSettings(settings: SettingsService, requestedMode?: ImportMode | null): ImportSettings {
  const { importMode, importTemplate } = readCoreSettings(settings);
  return {
    mode: requestedMode ?? importMode,
    template: importTemplate,
    videoExtensions: VIDEO_EXTENSIONS,
  };
}

function readVideoFiles(sourcePath: string, itemTitle: string): ImportFileCandidate[] {
  const files = readDirectoryRecursively(sourcePath);
  const candidates: ImportFileCandidate[] = [];

  for (const filePath of files) {
    const name = fileName(filePath);
    if (!isVideoFile(name, VIDEO_EXTENSIONS)) {
      continue;
    }
    const parsed = parseRelease(name);
    if (isSampleOrExtra(name, parsed, itemTitle)) {
      continue;
    }

    candidates.push({
      path: filePath,
      name,
      size: fileSize(filePath),
      parsed,
      season: null,
      episode: null,
    });
  }

  return candidates;
}

interface ImportPipelineOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly settings: SettingsService;
  /**
   * Optional filesystem abstraction for testing cross-device scenarios
   * (hardlink → copy fallback) without real filesystem manipulation.
   * Defaults to node:fs.
   */
  readonly fs?: ImportFs;
  readonly publish?: PublishEvent;
  readonly logger?: Logger;
  readonly albums?: AlbumImporter;
  /** Plans the imports of ebooks and audiobooks. */
  readonly books?: BookImporter;
  /** Removes replaced source torrents that no longer hold kept files (Rule 19). */
  readonly removeDownloads?: (downloadIds: readonly number[], deleteFiles: boolean) => Promise<unknown>;
}

const nodeFs: ImportFs = {
  stat: statSync,
  copyFile,
  link: linkSync,
  rename: renameSync,
  unlink: unlinkSync,
  rm: rmSync,
  mkdir: (path, options) => {
    mkdirSync(path, options);
  },
};

async function findTemporaryFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const entryPath = `${directory.replace(/\/+$/u, "")}/${entry.name}`;
    if (entry.isDirectory()) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one folder at a time keeps few handles open
      found.push(...(await findTemporaryFiles(entryPath)));
    } else if (entry.isFile() && isTemporaryFile(entry.name)) {
      found.push(entryPath);
    }
  }
  return found;
}

export function createImportPipeline(options: ImportPipelineOptions): ImportPipeline {
  const { db, downloads, library, settings, fs: providedFs, publish, logger, albums, books, removeDownloads } = options;
  const fs = providedFs ?? nodeFs;

  const importing = new Set<number>();
  let lastTurn: Promise<unknown> = Promise.resolve();

  /**
   * Imports run one at a time, as each plans from what the one before it left
   * on disk. Resolves to the function that ends the turn.
   */
  async function takeTurn(): Promise<() => void> {
    const previous = lastTurn;
    const turn = Promise.withResolvers<null>();
    lastTurn = turn.promise;
    await previous;
    return () => {
      turn.resolve(null);
    };
  }

  function planVideos(input: {
    readonly item: ItemRow;
    readonly module: LibraryModule;
    readonly download: DownloadRow;
    readonly sourcePath: string;
    readonly rootFolder: string;
    readonly template: string | null;
    readonly mode: ImportMode;
  }): PlacementPlan {
    const { item, module, download, sourcePath, rootFolder, template, mode } = input;
    const { versionId } = download;
    const candidates = readVideoFiles(sourcePath, item.title);
    if (candidates.length === 0) {
      throw new Error(`No importable video files found in ${sourcePath}`);
    }
    // TV imports translate release (TVDB) coordinates through the stored
    // episode mapping; movies ignore these.
    const byEpisode = libraryFor(module).wantedAs === "episodes";
    const episodes = byEpisode ? library.findEpisodesBySeries(item.id) : [];
    const seasonNumbers = new Map(
      (byEpisode ? library.findSeasonsBySeries(item.id) : []).map((season) => [season.id, season.seasonNumber]),
    );

    return planPlacements({
      candidates,
      item,
      module,
      episodeId: download.episodeId ?? null,
      episodes,
      seasonNumbers,
      counted: byEpisode ? countedIn(library, item) : null,
      rootFolder,
      mode,
      template,
      releaseTitle: download.releaseTitle,
      version: versionId === null ? null : (createVersionsRepository(db).byId(versionId)?.name ?? null),
      exists: (destination) => isPresent(fs, destination),
    });
  }

  async function planAlbum(
    item: ItemRow,
    input: {
      readonly sourcePath: string;
      readonly rootFolder: string;
      readonly mode: ImportMode;
      readonly choice?: AlbumChoice;
    },
  ): Promise<PlacementPlan> {
    if (albums === undefined) {
      throw new Error("Music imports are not set up");
    }
    // The naming template of the settings is written for videos, so it is not used here.
    const plan = await albums.plan({ item, ...input });
    return plan;
  }

  /** The plan without the files that are worse than what they would replace. */
  async function keepBetter(
    plan: PlacementPlan,
    context: {
      readonly item: ItemRow;
      readonly module: LibraryModule;
      readonly download: DownloadRow;
      readonly askFirst: boolean;
    },
  ): Promise<{
    readonly plan: PlacementPlan;
    readonly leftOut: number;
    readonly replacementOverrides?: Parameters<typeof executePlan>[1]["replacementOverrides"];
  }> {
    const { askFirst, ...subject } = context;
    const rawWorse = await worsePlacements(plan, {
      ...subject,
      db,
      downloads,
      library,
      exists: (file) => isPresent(fs, file),
    });
    const { remaining: worse, overridden } = splitReplacedWorse(db, subject, rawWorse);
    if (worse.size === 0) {
      return { plan, leftOut: 0, replacementOverrides: overridden };
    }
    if (askFirst || worse.size === plan.placements.length) {
      throw new BetterFilesError([...worse.values()], plan.placements.length);
    }
    const placements = plan.placements.filter((placement) => !worse.has(placement));
    return { plan: { ...plan, placements }, leftOut: worse.size, replacementOverrides: overridden };
  }

  async function runImport(
    downloadId: number,
    input: Parameters<ImportPipeline["importDownload"]>[1],
  ): Promise<ImportResult> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      throw new Error(`Download ${downloadId} not found`);
    }

    if (download.status === "imported") {
      throw new Error(`Download ${downloadId} is already imported`);
    }

    const importSettings = resolveImportSettings(settings, input.mode);
    const itemId = download.itemId ?? null;
    const item = itemId === null ? null : library.findItemById(itemId);
    if (item === null) {
      throw new Error(`Download ${downloadId} references unknown item ${itemId}`);
    }

    const module = parseModule(item.module);
    const rootFolders = library.findRootFolders(module);
    const rootFolderRow = rootFolders.find((folder) => folder.id === item.rootFolderId) ?? rootFolders[0];
    if (rootFolderRow === undefined) {
      throw new Error(`No root folder configured for module ${module}`);
    }
    const rootFolder = rootFolderRow.path;

    const template = input.template ?? importSettings.template ?? null;
    const { media } = libraryFor(module);
    let planned: PlacementPlan;
    if (media === "audio") {
      planned = await planAlbum(item, { ...input, rootFolder, mode: importSettings.mode });
    } else if (media === "text" || media === "speech") {
      planned = await planWithBooks(books, {
        item,
        module,
        sourcePath: input.sourcePath,
        rootFolder,
        mode: importSettings.mode,
        releaseTitle: download.releaseTitle,
        confirmed: input.confirmed === true,
      });
    } else {
      planned = planVideos({
        item,
        module,
        download,
        sourcePath: input.sourcePath,
        rootFolder,
        template,
        mode: importSettings.mode,
      });
      if (libraryFor(module).wantedAs === "episodes") {
        planned = withoutSkippedEpisodes({ db, library, downloadId, itemId: item.id, planned });
        if (planned.placements.length === 0) {
          downloads.updateDownload(downloadId, { status: "imported" });
          return {
            downloadId,
            itemId: item.id,
            module,
            mode: importSettings.mode,
            files: [],
            sourceFiles: [],
            leftOut: 0,
          };
        }
      }
    }
    const {
      plan: taken,
      leftOut,
      replacementOverrides,
    } = input.replaceBetter === true || download.replaceBetter
      ? { plan: planned, leftOut: 0, replacementOverrides: undefined }
      : await keepBetter(planned, { item, module, download, askFirst: input.askFirst === true });
    const mediaFiles = createMediaFilesRepository(db);
    const rule = replaceRule({
      itemId: item.id,
      versionId: download.versionId,
      module,
      library,
      mediaFiles,
      placements: taken.placements,
      exists: (file) => isPresent(fs, file),
    });
    const plan = besideKeptFiles(taken, rule, { itemId: item.id, mediaFiles });
    const executed = await executePlan(plan, {
      db,
      downloads,
      library,
      fs,
      item,
      module,
      mode: importSettings.mode,
      downloadId,
      versionId: download.versionId,
      releaseTitle: download.releaseTitle,
      episodeId: download.episodeId ?? null,
      settings: { template },
      leftOut,
      sourcePath: input.sourcePath,
      recycle: openRecycle(
        { db, settings, logger },
        { module, itemId: item.id, title: item.title, reason: "replaced" },
      ),
      replacementOverrides,
      logger,
    });
    const { importResult, removedPaths, copyReason } = executed;

    if (copyReason !== null) {
      logger?.warn("import copied instead of hardlinking", {
        downloadId,
        sourcePath: input.sourcePath,
        rootFolder,
        reason: copyReason,
      });
    }

    if (libraryFor(module).media === "video") {
      await readFileLanguages(db, item.id);
    }
    await plan.finish?.();
    await finishReplacementSwap(db, { itemId: importResult.itemId, ...executed }, { removeDownloads, logger });
    publish?.("import.finished", {
      itemId: importResult.itemId,
      mediaFileIds: importResult.files.map((file) => file.mediaFileId),
      removedPaths,
      sourcePath: input.sourcePath,
      sources: importResult.files.flatMap((file) =>
        plan.placements
          .filter((placement) => placement.destinationPath === file.path)
          .map((placement) => ({ mediaFileId: file.mediaFileId, path: placement.sourcePath })),
      ),
    });

    return { ...importResult, leftOut };
  }

  async function importDownload(
    downloadId: number,
    input: Parameters<ImportPipeline["importDownload"]>[1],
  ): Promise<ImportResult> {
    if (importing.has(downloadId)) {
      throw new Error(`Download ${String(downloadId)} is already being imported`);
    }
    importing.add(downloadId);
    const endTurn = await takeTurn();
    try {
      return await runImport(downloadId, input);
    } finally {
      importing.delete(downloadId);
      endTurn();
    }
  }

  async function removeLeftovers(): Promise<readonly string[]> {
    const roots = LIBRARY_MODULES.flatMap((module) => library.findRootFolders(module).map((folder) => folder.path));
    const removed: string[] = [];
    const endTurn = await takeTurn();
    try {
      for (const root of roots) {
        // eslint-disable-next-line eslint/no-await-in-loop -- one folder at a time keeps few handles open
        for (const leftover of await findTemporaryFiles(root)) {
          try {
            fs.rm(leftover, { force: true });
            removed.push(leftover);
          } catch (error) {
            logger?.warn("unfinished import file not removed", {
              path: leftover,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    } finally {
      endTurn();
    }
    if (removed.length > 0) {
      logger?.info("unfinished import files removed", { paths: removed });
    }
    return removed;
  }

  return { importDownload, removeLeftovers, ...(albums === undefined ? {} : { albums }) };
}
