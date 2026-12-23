/* eslint-disable import/max-dependencies -- import pipeline composes library, downloads, naming and the TVDB overlay */
import type { Database } from "bun:sqlite";
import type { LibraryRepository } from "../library/repository";
import type { ParsedRelease } from "../releases/types";
import { parseRelease } from "../releases/parser";
import type { DownloadRepository } from "../downloads/types";
import type { ImportMode } from "./types";
import type { SettingsService } from "../settings";
import { isLibraryModule, type LibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  copyFileSync,
} from "node:fs";
import { planPlacements } from "./planner";
import { executePlan, type ImportFs } from "./executor";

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
    },
  ) => ImportResult;
}

const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"];

const EXTRA_WORDS = new Set([
  "extras",
  "extra",
  "featurette",
  "featurettes",
  "trailer",
  "trailers",
]);

const DEFAULT_MODE: ImportMode = "hardlink";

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
  let items: string[] = [];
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

function getSetting(settings: SettingsService, key: string, fallback: string): string {
  const value = settings.get(key);
  return value === undefined || value === "" ? fallback : value;
}

function parseImportMode(value: string | undefined): ImportMode {
  if (value === "hardlink" || value === "copy" || value === "move") {
    return value;
  }
  return DEFAULT_MODE;
}

function parseModule(module: string): LibraryModule {
  if (isLibraryModule(module)) {
    return module;
  }
  throw new Error(`Unknown module "${module}"`);
}

function resolveImportSettings(
  settings: SettingsService,
  requestedMode?: ImportMode | null,
): ImportSettings {
  const requested =
    requestedMode ?? parseImportMode(getSetting(settings, "imports.mode", DEFAULT_MODE));
  return {
    mode: requested,
    template: getSetting(settings, "imports.template", "") || null,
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
}

const nodeFs: ImportFs = {
  stat: statSync,
  copyFile: copyFileSync,
  link: linkSync,
  rename: renameSync,
  unlink: unlinkSync,
  rm: rmSync,
  mkdir: (path, options) => {
    mkdirSync(path, options);
  },
};

function isPresent(fs: ImportFs, path: string): boolean {
  try {
    fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

export function createImportPipeline(options: ImportPipelineOptions): ImportPipeline {
  const { db, downloads, library, settings, fs: providedFs, publish } = options;
  const fs = providedFs ?? nodeFs;

  function importDownload(
    downloadId: number,
    input: {
      readonly sourcePath: string;
      readonly mode?: ImportMode | null;
      readonly template?: string | null;
    },
  ): ImportResult {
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
    const candidates = readVideoFiles(input.sourcePath, item.title);
    if (candidates.length === 0) {
      throw new Error(`No importable video files found in ${input.sourcePath}`);
    }

    const rootFolders = library.findRootFolders(module);
    const rootFolderRow =
      rootFolders.find((folder) => folder.id === item.rootFolderId) ?? rootFolders[0];
    if (rootFolderRow === undefined) {
      throw new Error(`No root folder configured for module ${module}`);
    }
    const rootFolder = rootFolderRow.path;

    const template = input.template ?? importSettings.template ?? null;
    // TV imports translate release (TVDB) coordinates through the stored
    // episode mapping; movies ignore these.
    const episodes = module === "tv" ? library.findEpisodesBySeries(item.id) : [];
    const seasonNumbers = new Map(
      (module === "tv" ? library.findSeasonsBySeries(item.id) : []).map((season) => [
        season.id,
        season.seasonNumber,
      ]),
    );

    const plan = planPlacements({
      candidates,
      item,
      module,
      episodeId: download.episodeId ?? null,
      episodes,
      seasonNumbers,
      rootFolder,
      mode: importSettings.mode,
      template,
      releaseTitle: download.releaseTitle,
      exists: (destination) => isPresent(fs, destination),
    });
    const { importResult, removedPaths } = executePlan(plan, {
      db,
      downloads,
      library,
      fs,
      item,
      module,
      mode: importSettings.mode,
      downloadId,
      releaseTitle: download.releaseTitle,
      episodeId: download.episodeId ?? null,
      settings: { template },
    });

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

    return {
      downloadId: importResult.downloadId,
      itemId: importResult.itemId,
      module: importResult.module,
      mode: importResult.mode,
      files: importResult.files,
      sourceFiles: importResult.sourceFiles,
    };
  }

  return { importDownload };
}
