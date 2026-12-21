/* eslint-disable import/max-dependencies -- import pipeline composes library, downloads, naming and the TVDB overlay */
import type { Database } from "bun:sqlite";
import type { EpisodeRow, LibraryRepository, ItemRow } from "../library/repository";
import type { ParsedRelease } from "../releases/types";
import { parseRelease } from "../releases/parser";
import type { DownloadRepository } from "../downloads/types";
import type { ImportMode } from "./types";
import type { SettingsService } from "../settings";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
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

const SAMPLE_KEYWORDS = ["sample", "extras", "extra", "behind", "featurette", "trailer"];

const DEFAULT_MODE: ImportMode = "hardlink";

function isVideoFile(name: string, videoExtensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return videoExtensions.some((extension) => lower.endsWith(extension));
}

function isSampleOrExtra(name: string): boolean {
  const lower = name.toLowerCase();
  return SAMPLE_KEYWORDS.some((keyword) => lower.includes(keyword));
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

function parseModule(module: string): "movies" | "tv" {
  if (module === "movies" || module === "tv") {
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

function readVideoFiles(sourcePath: string): ImportFileCandidate[] {
  const files = readDirectoryRecursively(sourcePath);
  const candidates: ImportFileCandidate[] = [];

  for (const filePath of files) {
    const name = fileName(filePath);
    if (!isVideoFile(name, VIDEO_EXTENSIONS)) {
      continue;
    }
    if (isSampleOrExtra(name)) {
      continue;
    }

    candidates.push({
      path: filePath,
      name,
      size: fileSize(filePath),
      parsed: parseRelease(name),
      season: null,
      episode: null,
    });
  }

  return candidates;
}

/**
 * Pure planning: given scanned candidates, decide where each file goes and
 * which library episodes it links to. No filesystem or database access —
 * delegates to the pure planner in `./planner`.
 */
function planImport(options: {
  readonly candidates: readonly ImportFileCandidate[];
  readonly item: ItemRow;
  readonly module: "movies" | "tv";
  readonly episodeId: number | null;
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly rootFolder: string;
  readonly mode: ImportMode;
  readonly template: string | null;
}): {
  readonly placements: readonly {
    readonly sourcePath: string;
    readonly destinationPath: string;
    readonly relativePath: string;
    readonly mode: ImportMode;
    readonly episodeIds: readonly number[];
  }[];
} {
  const {
    candidates,
    item,
    module,
    episodeId,
    episodes,
    seasonNumbers,
    rootFolder,
    mode,
    template,
  } = options;

  return planPlacements({
    candidates: candidates.map((candidate) => ({
      path: candidate.path,
      name: candidate.name,
      size: candidate.size,
      parsed: candidate.parsed,
      season: candidate.season,
      episode: candidate.episode,
    })),
    item,
    module,
    episodeId,
    episodes,
    seasonNumbers,
    rootFolder,
    mode,
    template,
  });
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
}

const nodeFs: ImportFs = {
  stat: statSync,
  readFile: readFileSync,
  writeFile: writeFileSync,
  copyFile: copyFileSync,
  link: linkSync,
  rename: renameSync,
  unlink: unlinkSync,
  rm: rmSync,
  mkdir: (path, options) => {
    mkdirSync(path, options);
  },
};

export function createImportPipeline(options: ImportPipelineOptions): ImportPipeline {
  const { db, downloads, library, settings, fs: providedFs } = options;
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
    const candidates = readVideoFiles(input.sourcePath);
    if (candidates.length === 0) {
      throw new Error(`No importable video files found in ${input.sourcePath}`);
    }

    const rootFolders = library.findRootFolders(module);
    const [rootFolderRow] = rootFolders;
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

    const { importResult } = executePlan(
      planImport({
        candidates,
        item,
        module,
        episodeId: download.episodeId ?? null,
        episodes,
        seasonNumbers,
        rootFolder,
        mode: importSettings.mode,
        template,
      }),
      {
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
      },
    );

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
