import type { Database } from "bun:sqlite";
import type { LibraryRepository, ItemRow } from "../library/repository";
import type { DownloadRepository } from "../downloads/types";
import type { ImportedFile, MediaFileRow } from "./types";
import type { PlacementPlan } from "./planner";
import { createMediaFilesRepository, type MediaFilesRepository } from "./repository";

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

  const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;

  if (actualMode === "hardlink") {
    try {
      fs.link(sourcePath, tempPath);
      fs.rename(tempPath, destinationPath);
      // Renaming a link onto another link of the same inode leaves both names.
      fs.rm(tempPath, { force: true });
      return "hardlink";
    } catch {
      // Fall through to copy.
    }
    return placeFile(fs, { sourcePath, destinationPath, mode: "copy" });
  }

  if (actualMode === "copy") {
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
    fs.copyFile(sourcePath, tempPath);
    fs.rename(tempPath, destinationPath);
    fs.rm(sourcePath, { force: true });
    return "move";
  } catch {
    fs.rm(tempPath, { force: true });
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
  /** Earlier library files this import took off the disk. */
  readonly removedPaths: readonly string[];
}

/**
 * Refuse a plan that would overwrite one of its own files or a file that
 * belongs to another item. Runs before the disk is touched.
 */
function assertDestinationsFree(
  plan: PlacementPlan,
  itemId: number,
  mediaFiles: MediaFilesRepository,
): void {
  const destinations = new Set<string>();
  for (const { destinationPath } of plan.placements) {
    if (destinations.has(destinationPath)) {
      throw new Error(`Several files would be imported to ${destinationPath}`);
    }
    destinations.add(destinationPath);
    const owner = mediaFiles.findMediaFileByPath(destinationPath);
    if (owner !== null && owner.itemId !== itemId) {
      throw new Error(`${destinationPath} already belongs to item ${String(owner.itemId)}`);
    }
  }
}

export function executePlan(plan: PlacementPlan, options: ExecutePlanOptions): ExecutePlanResult {
  const { fs, db, downloads, library, item, module, mode, downloadId, releaseTitle, episodeId } =
    options;
  const mediaFiles = createMediaFilesRepository(db);
  assertDestinationsFree(plan, item.id, mediaFiles);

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
  }

  const sourceFiles = plan.placements.map((placement) => placement.sourcePath);
  const placedPaths = new Set(plan.placements.map((placement) => placement.destinationPath));
  const importedEpisodeIds = new Set(plan.placements.flatMap((placement) => placement.episodeIds));

  /**
   * A movie has one current file, so every earlier file is superseded. A
   * series file is superseded only when this import covers all its episodes.
   */
  const isSuperseded = (file: MediaFileRow): boolean => {
    if (placedPaths.has(file.path) || module === "movies") {
      return true;
    }
    const linked = mediaFiles.findEpisodeIds(file.id);
    return linked.length > 0 && linked.every((id) => importedEpisodeIds.has(id));
  };

  const { createdMediaFiles, superseded } = db.transaction(() => {
    const replaced = mediaFiles.findMediaFilesByItem(item.id).filter((file) => isSuperseded(file));
    for (const file of replaced) {
      mediaFiles.deleteMediaFile(file.id);
    }

    const created = plan.placements.map((placement) => {
      const mediaFile = mediaFiles.createMediaFile({
        itemId: item.id,
        path: placement.destinationPath,
        relativePath: placement.relativePath,
        size: fs.stat(placement.destinationPath).size,
        quality: placement.quality,
        codec: null,
        hdr: null,
        language: null,
        releaseGroup: null,
        sourceDownloadId: downloadId,
      });
      for (const linkedEpisodeId of placement.episodeIds) {
        mediaFiles.linkEpisode({ mediaFileId: mediaFile.id, episodeId: linkedEpisodeId });
      }
      return mediaFile;
    });

    downloads.markImported(downloadId);
    library.updateItemStatus(item.id, "available");
    downloads.createHistory({
      itemId: item.id,
      episodeId: episodeId ?? null,
      eventType: "import",
      data: { downloadId, releaseTitle, mode: usedMode, fileCount: plan.placements.length },
    });
    if (replaced.length > 0) {
      downloads.createHistory({
        itemId: item.id,
        episodeId: episodeId ?? null,
        eventType: "upgrade",
        data: { downloadId, releaseTitle, mode: usedMode, replacedFileCount: replaced.length },
      });
    }
    return { createdMediaFiles: created, superseded: replaced };
  })();

  // Old versions leave the disk last, once the new rows are committed.
  const removedPaths = superseded.map((file) => file.path).filter((path) => !placedPaths.has(path));
  for (const path of removedPaths) {
    try {
      fs.unlink(path);
    } catch {
      // Already missing.
    }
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

  return { importResult, removedPaths };
}
