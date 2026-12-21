import type { Database } from "bun:sqlite";
import type { LibraryRepository, ItemRow } from "../library/repository";
import type { DownloadRepository } from "../downloads/types";
import type { ImportedFile, MediaFileRow } from "./types";
import type { PlacementPlan } from "./planner";
import { createMediaFilesRepository } from "./repository";

/**
 * Minimal filesystem interface used by the import executor. In production it
 * wraps node:fs; in tests it can be backed by an in-memory filesystem so
 * placement execution is testable without touching the real filesystem.
 */
export interface ImportFs {
  readonly stat: (path: string) => {
    readonly size: number;
    readonly isDirectory: () => boolean;
    readonly dev: number;
  };
  readonly readFile: (path: string) => Uint8Array;
  readonly writeFile: (path: string, data: Uint8Array) => void;
  readonly copyFile: (sourcePath: string, destinationPath: string) => void;
  readonly link: (sourcePath: string, destinationPath: string) => void;
  readonly rename: (oldPath: string, newPath: string) => void;
  readonly unlink: (path: string) => void;
  readonly rm: (
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean },
  ) => void;
  readonly mkdir: (path: string, options?: { readonly recursive?: boolean }) => void;
}

function sameFilesystem(fs: ImportFs, a: string, b: string): boolean {
  try {
    const dirA = a.slice(0, a.lastIndexOf("/")) || "/";
    const dirB = b.slice(0, b.lastIndexOf("/")) || "/";
    return fs.stat(dirA).dev === fs.stat(dirB).dev;
  } catch {
    return false;
  }
}

function ensureDirectory(fs: ImportFs, directory: string): void {
  fs.mkdir(directory, { recursive: true });
}

function placeFile(
  fs: ImportFs,
  args: {
    readonly sourcePath: string;
    readonly destinationPath: string;
    readonly mode: "hardlink" | "copy" | "move";
  },
): "hardlink" | "copy" | "move" {
  const { sourcePath, destinationPath, mode } = args;
  ensureDirectory(fs, destinationPath.slice(0, destinationPath.lastIndexOf("/")));

  const actualMode =
    mode === "hardlink" && !sameFilesystem(fs, sourcePath, destinationPath) ? "copy" : mode;

  if (actualMode === "hardlink") {
    try {
      fs.link(sourcePath, destinationPath);
      return "hardlink";
    } catch {
      // Fall through to copy.
    }
    return placeFile(fs, { sourcePath, destinationPath, mode: "copy" });
  }

  if (actualMode === "copy") {
    const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
    try {
      fs.copyFile(sourcePath, tempPath);
      fs.rename(tempPath, destinationPath);
      return "copy";
    } catch {
      try {
        fs.rm(tempPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw new Error(`Failed to copy ${sourcePath} to ${destinationPath}`);
    }
  }

  // move
  try {
    if (sameFilesystem(fs, sourcePath, destinationPath)) {
      fs.rename(sourcePath, destinationPath);
      return "move";
    }
    const content = fs.readFile(sourcePath);
    const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
    fs.writeFile(tempPath, content);
    fs.rename(tempPath, destinationPath);
    fs.rm(sourcePath, { force: true });
    return "move";
  } catch {
    throw new Error(`Failed to move ${sourcePath} to ${destinationPath}`);
  }
}

export interface ExecutePlanOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly fs: ImportFs;
  readonly item: ItemRow;
  readonly module: string;
  readonly mode: "hardlink" | "copy" | "move";
  readonly downloadId: number;
  readonly releaseTitle: string;
  readonly episodeId: number | null;
  readonly settings: { readonly template: string | null };
}

export interface ExecutePlanResult {
  readonly importResult: {
    readonly downloadId: number;
    readonly itemId: number;
    readonly module: string;
    readonly mode: "hardlink" | "copy" | "move";
    readonly files: readonly ImportedFile[];
    readonly sourceFiles: readonly string[];
  };
}

export function executePlan(plan: PlacementPlan, options: ExecutePlanOptions): ExecutePlanResult {
  const { fs, db, downloads, library, item, module, mode, downloadId, releaseTitle, episodeId } =
    options;
  const mediaFiles = createMediaFilesRepository(db);

  const createdMediaFiles: MediaFileRow[] = [];
  const sourceFiles: string[] = [];
  let usedMode: "hardlink" | "copy" | "move" = mode;

  for (const placement of plan.placements) {
    const actualMode = placeFile(fs, {
      sourcePath: placement.sourcePath,
      destinationPath: placement.destinationPath,
      mode: placement.mode,
    });
    if (actualMode !== mode) {
      usedMode = actualMode;
    }

    const mediaFile = mediaFiles.createMediaFile({
      itemId: item.id,
      path: placement.destinationPath,
      relativePath: placement.relativePath,
      size: fs.stat(placement.destinationPath).size,
      quality: null,
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: downloadId,
    });
    createdMediaFiles.push(mediaFile);
    sourceFiles.push(placement.sourcePath);

    for (const linkedEpisodeId of placement.episodeIds) {
      mediaFiles.linkEpisode({ mediaFileId: mediaFile.id, episodeId: linkedEpisodeId });
    }
  }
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
    episodeId: episodeId ?? null,
    eventType: "import",
    data: {
      downloadId,
      releaseTitle,
      mode: usedMode,
      fileCount: plan.placements.length,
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
      fs.unlink(previous.path);
    } catch {
      // File may already be missing; continue cleaning up the database row.
    }
    mediaFiles.deleteMediaFile(previous.id);
  }
  if (previousMediaFiles.length > 0) {
    downloads.createHistory({
      itemId: item.id,
      episodeId: episodeId ?? null,
      eventType: "upgrade",
      data: {
        downloadId,
        releaseTitle,
        mode: usedMode,
        replacedFileCount: previousMediaFiles.length,
      },
    });
  }

  const importResult = {
    downloadId,
    itemId: item.id,
    module,
    mode: usedMode,
    files: createdMediaFiles.map((file) => ({
      mediaFileId: file.id,
      path: file.path,
      relativePath: file.relativePath,
      size: file.size,
      quality: file.quality,
      episodeIds: plan.placements.find((p) => p.destinationPath === file.path)?.episodeIds ?? [],
    })) as readonly ImportedFile[],
    sourceFiles,
  };

  return { importResult };
}
