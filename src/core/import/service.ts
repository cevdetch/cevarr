/* eslint-disable import/max-dependencies -- import pipeline composes library, downloads, naming and the TVDB overlay */
import type { Database } from "bun:sqlite";
import type { EpisodeRow, LibraryRepository, ItemRow } from "../library/repository";
import { translateEpisode } from "../metadata/mapping";
import type { ParsedRelease } from "../releases/types";
import { parseRelease } from "../releases/parser";
import { createMediaFilesRepository } from "./repository";
import { buildDestinationPath, renderName } from "./naming";
import type { DownloadRepository } from "../downloads/types";
import type { ImportMode, MediaFileRow } from "./types";
import type { SettingsService } from "../settings";
import {
  readdirSync,
  statSync,
  mkdirSync,
  linkSync,
  renameSync,
  rmSync,
  unlinkSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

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

function sameFilesystem(a: string, b: string): boolean {
  try {
    const dirA = a.slice(0, a.lastIndexOf("/")) || "/";
    const dirB = b.slice(0, b.lastIndexOf("/")) || "/";
    const statA = statSync(dirA);
    const statB = statSync(dirB);
    return statA.dev === statB.dev;
  } catch {
    return false;
  }
}

function ensureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true });
}

function fileName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

function fileSize(path: string): number {
  try {
    return statSync(path).size ?? 0;
  } catch {
    return 0;
  }
}

function qualityText(parsed: ParsedRelease): string {
  if (parsed.resolution === null || parsed.source === null) {
    return "unknown";
  }
  return `${parsed.resolution} ${parsed.source}`;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1);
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

function placeFile(sourcePath: string, destinationPath: string, mode: ImportMode): ImportMode {
  ensureDirectory(destinationPath.slice(0, destinationPath.lastIndexOf("/")));

  const actualMode =
    mode === "hardlink" && !sameFilesystem(sourcePath, destinationPath) ? "copy" : mode;

  if (actualMode === "hardlink") {
    try {
      linkSync(sourcePath, destinationPath);
      return "hardlink";
    } catch {
      // Fall through to copy.
    }
    return placeFile(sourcePath, destinationPath, "copy");
  }

  if (actualMode === "copy") {
    const content = readFileSync(sourcePath);
    const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
    try {
      writeFileSync(tempPath, content);
      renameSync(tempPath, destinationPath);
      return "copy";
    } catch {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw new Error(`Failed to copy ${sourcePath} to ${destinationPath}`);
    }
  }

  // move
  try {
    if (sameFilesystem(sourcePath, destinationPath)) {
      renameSync(sourcePath, destinationPath);
      return "move";
    }
    const content = readFileSync(sourcePath);
    const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
    writeFileSync(tempPath, content);
    renameSync(tempPath, destinationPath);
    rmSync(sourcePath, { force: true });
    return "move";
  } catch {
    throw new Error(`Failed to move ${sourcePath} to ${destinationPath}`);
  }
}

interface PlaceMovieOptions {
  readonly candidates: readonly ImportFileCandidate[];
  readonly item: ItemRow;
  readonly rootFolder: string;
  readonly settings: ImportSettings;
  readonly template: string | null;
  readonly importedFiles: ImportedFile[];
}

function placeMovie(options: PlaceMovieOptions): ImportMode {
  const { candidates, item, rootFolder, settings, template, importedFiles } = options;

  // Pick the largest video file for a movie.
  let best: ImportFileCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null || candidate.size > best.size) {
      best = candidate;
    }
  }
  if (best === null) {
    return settings.mode;
  }

  const relative = renderName({
    item,
    module: "movies",
    quality: qualityText(best.parsed),
    extension: extensionOf(best.name),
    template,
  });
  const destination = buildDestinationPath(rootFolder, relative);
  placeFile(best.path, destination, settings.mode);
  importedFiles.push({
    mediaFileId: 0,
    path: destination,
    relativePath: relative,
    size: best.size,
    quality: qualityText(best.parsed),
    episodeIds: [],
  });
  return settings.mode;
}

interface PlaceTvOptions {
  readonly candidates: readonly ImportFileCandidate[];
  readonly item: ItemRow;
  readonly episodeId: number | null;
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly rootFolder: string;
  readonly settings: ImportSettings;
  readonly template: string | null;
  readonly importedFiles: ImportedFile[];
}

function placeTv(options: PlaceTvOptions): ImportMode {
  const {
    candidates,
    item,
    episodeId,
    episodes,
    seasonNumbers,
    rootFolder,
    settings,
    template,
    importedFiles,
  } = options;

  if (episodeId !== null) {
    // A single episode download: link every candidate to that episode and
    // name the file with the episode's TMDB coordinates.
    const known = episodes.find((episode) => episode.id === episodeId) ?? null;
    const knownSeasonNumber = known === null ? null : (seasonNumbers.get(known.seasonId) ?? null);
    for (const candidate of candidates) {
      const relative = renderName({
        item,
        module: "tv",
        season:
          knownSeasonNumber === null
            ? { seasonNumber: candidate.parsed.season ?? 0 }
            : { seasonNumber: knownSeasonNumber },
        episode: {
          episodeNumber: known?.episodeNumber ?? candidate.parsed.episode ?? 0,
          title: known?.title ?? "",
        },
        quality: qualityText(candidate.parsed),
        extension: extensionOf(candidate.name),
        template,
      });
      const destination = buildDestinationPath(rootFolder, relative);
      placeFile(candidate.path, destination, settings.mode);
      importedFiles.push({
        mediaFileId: 0,
        path: destination,
        relativePath: relative,
        size: candidate.size,
        quality: qualityText(candidate.parsed),
        episodeIds: [episodeId],
      });
    }
    return settings.mode;
  }

  // Season pack or unassigned TV download: group candidates by season, map to episodes.
  const bySeason = new Map<number, ImportFileCandidate[]>();
  const unassigned: ImportFileCandidate[] = [];
  for (const candidate of candidates) {
    const season = candidate.parsed.season ?? null;
    const episode = candidate.parsed.episode ?? null;
    if (season === null || episode === null) {
      unassigned.push(candidate);
      continue;
    }
    const list = bySeason.get(season) ?? [];
    list.push(candidate);
    bySeason.set(season, list);
  }

  for (const candidate of unassigned) {
    const relative = renderName({
      item,
      module: "tv",
      quality: qualityText(candidate.parsed),
      extension: extensionOf(candidate.name),
      template,
    });
    const destination = buildDestinationPath(rootFolder, relative);
    placeFile(candidate.path, destination, settings.mode);
    importedFiles.push({
      mediaFileId: 0,
      path: destination,
      relativePath: relative,
      size: candidate.size,
      quality: qualityText(candidate.parsed),
      episodeIds: [],
    });
  }

  for (const [seasonNumber, seasonCandidates] of bySeason) {
    for (const candidate of seasonCandidates) {
      // Release filenames use TVDB numbering; translate to the mapped TMDB
      // episode so the file is named and linked with library coordinates.
      const mapped = translateEpisode({
        episodes,
        seasonNumbers,
        releaseSeason: seasonNumber,
        releaseEpisode: candidate.parsed.episode ?? 0,
      });
      const mappedSeasonNumber =
        mapped === null ? seasonNumber : (seasonNumbers.get(mapped.seasonId) ?? seasonNumber);
      const relative = renderName({
        item,
        module: "tv",
        season: { seasonNumber: mappedSeasonNumber },
        episode: {
          episodeNumber: mapped?.episodeNumber ?? candidate.parsed.episode ?? 0,
          title: mapped?.title ?? "",
        },
        quality: qualityText(candidate.parsed),
        extension: extensionOf(candidate.name),
        template,
      });
      const destination = buildDestinationPath(rootFolder, relative);
      placeFile(candidate.path, destination, settings.mode);
      importedFiles.push({
        mediaFileId: 0,
        path: destination,
        relativePath: relative,
        size: candidate.size,
        quality: qualityText(candidate.parsed),
        episodeIds: mapped === null ? [] : [mapped.id],
      });
    }
  }

  return settings.mode;
}

interface PlaceFilesOptions {
  readonly candidates: readonly ImportFileCandidate[];
  readonly item: ItemRow;
  readonly module: "movies" | "tv";
  readonly episodeId: number | null;
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly rootFolder: string;
  readonly settings: ImportSettings;
  readonly template: string | null;
  readonly importedFiles: ImportedFile[];
}

function placeFiles(options: PlaceFilesOptions): ImportMode {
  const {
    candidates,
    item,
    module,
    episodeId,
    episodes,
    seasonNumbers,
    rootFolder,
    settings,
    template,
    importedFiles,
  } = options;

  if (module === "movies") {
    return placeMovie({
      candidates,
      item,
      rootFolder,
      settings,
      template,
      importedFiles,
    });
  }
  return placeTv({
    candidates,
    item,
    episodeId,
    episodes,
    seasonNumbers,
    rootFolder,
    settings,
    template,
    importedFiles,
  });
}

interface ImportPipelineOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly settings: SettingsService;
}

export function createImportPipeline(options: ImportPipelineOptions): ImportPipeline {
  const { db, downloads, library, settings } = options;
  const mediaFiles = createMediaFilesRepository(db);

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
    const importedFiles: ImportedFile[] = [];
    // TV imports translate release (TVDB) coordinates through the stored
    // episode mapping; movies ignore these.
    const episodes = module === "tv" ? library.findEpisodesBySeries(item.id) : [];
    const seasonNumbers = new Map(
      (module === "tv" ? library.findSeasonsBySeries(item.id) : []).map((season) => [
        season.id,
        season.seasonNumber,
      ]),
    );
    const usedMode = placeFiles({
      candidates,
      item,
      module,
      episodeId: download.episodeId ?? null,
      episodes,
      seasonNumbers,
      rootFolder,
      settings: importSettings,
      template,
      importedFiles,
    });

    // Record media files in the database.
    const createdMediaFiles: MediaFileRow[] = [];
    for (const imported of importedFiles) {
      const mediaFile = mediaFiles.createMediaFile({
        itemId: item.id,
        path: imported.path,
        relativePath: imported.relativePath,
        size: imported.size,
        quality: imported.quality,
        codec: null,
        hdr: null,
        language: null,
        releaseGroup: null,
        sourceDownloadId: downloadId,
      });
      createdMediaFiles.push(mediaFile);
      for (const episodeId of imported.episodeIds) {
        mediaFiles.linkEpisode({ mediaFileId: mediaFile.id, episodeId });
      }
    }

    // Mark the download as imported.
    downloads.markImported(downloadId);

    // Recompute item status.
    library.upsertItem({
      module: item.module,
      type: item.type,
      title: item.title,
      sortTitle: item.sortTitle,
      year: item.year,
      overview: item.overview,
      posterPath: item.posterPath,
      provider: item.provider,
      providerId: item.providerId,
      monitor: item.monitor,
      rootFolderId: item.rootFolderId,
      folderPath: item.folderPath,
      status: "available",
    });

    downloads.createHistory({
      itemId: item.id,
      episodeId: download.episodeId ?? null,
      eventType: "import",
      data: {
        downloadId,
        releaseTitle: download.releaseTitle,
        mode: usedMode,
        fileCount: importedFiles.length,
      },
    });

    // Upgrade: after a successful new import, delete any previously imported library
    // files for this item (old versions) and record an upgrade event. Never touch
    // the torrent files themselves.
    const previousMediaFiles = mediaFiles
      .findMediaFilesByItem(item.id)
      .filter((file) => file.sourceDownloadId !== downloadId);
    for (const previous of previousMediaFiles) {
      try {
        unlinkSync(previous.path);
      } catch {
        // File may already be missing; continue cleaning up the database row.
      }
      mediaFiles.deleteMediaFile(previous.id);
    }
    if (previousMediaFiles.length > 0) {
      downloads.createHistory({
        itemId: item.id,
        episodeId: download.episodeId ?? null,
        eventType: "upgrade",
        data: {
          downloadId,
          releaseTitle: download.releaseTitle,
          mode: usedMode,
          replacedFileCount: previousMediaFiles.length,
        },
      });
    }

    return {
      downloadId,
      itemId: item.id,
      module,
      mode: usedMode,
      files: importedFiles,
      sourceFiles: candidates.map((candidate) => candidate.path),
    };
  }

  return { importDownload };
}
