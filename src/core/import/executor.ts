import { lstatSync } from "node:fs";
import { libraryFor } from "../libraries";
import type { Logger } from "../logging";
import type { LibraryModule } from "../libraries";
import type { Database } from "bun:sqlite";
import type { ItemRow, LibraryRepository } from "../library/repository";
import type { DownloadRepository } from "../downloads/types";
import type { ImportedFile, ImportMode, MediaFileRow } from "./types";
import type { Placement, PlacementPlan, Sidecar } from "./planner";
import { clearJournal, noteStaged, pruneJournal } from "./journal";
import type { Owner } from "./journal";
import { createMediaFilesRepository } from "./repository";
import type { MediaFilesRepository } from "./repository";
import { isPresent, replaceableKeys, replaceRule } from "./replaceable";
import type { ReplaceRule } from "./replaceable";
import type { RecycleBatch } from "../library/recycle";
import { removeRows } from "../removed-rows";
import {
  replacedDownloadIdsForSwap,
  resolveReplacementsForFiles,
  splitReplacedWorse,
} from "../releases/replacement-requests";
import type { ResolvedReplacements } from "../releases/replacement-requests";
import type { Loss } from "../releases/wanted";
import type { RemovedRows } from "../removed-rows";
import { BetterFilesError } from "./worse-files";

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
  readonly copyFile: (sourcePath: string, destinationPath: string) => Promise<void>;
  readonly link: (sourcePath: string, destinationPath: string) => void;
  readonly rename: (oldPath: string, newPath: string) => void;
  readonly unlink: (path: string) => void;
  readonly rm: (path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }) => void;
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

/** The name a file has in the library folder until it is complete. */
const TEMPORARY_FILE = /.\.cevarr-tmp-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u;

export function isTemporaryFile(name: string): boolean {
  return TEMPORARY_FILE.test(name);
}

interface StagedFile {
  readonly sourcePath: string;
  readonly destinationPath: string;
  /** Null when the source itself is renamed into place. */
  readonly tempPath: string | null;
  readonly mode: ImportMode;
  /** Why a hardlink became a copy. */
  readonly copyReason: string | null;
}

function discardFile(fs: ImportFs, path: string): void {
  try {
    fs.rm(path, { force: true });
  } catch {
    // Removed at the next start.
  }
}

/** Put the file beside its destination under a temporary name. */
async function stageFile(
  fs: ImportFs,
  file: {
    readonly sourcePath: string;
    readonly destinationPath: string;
    readonly mode: ImportMode;
    readonly correct?: (copyPath: string) => Promise<void>;
  },
): Promise<StagedFile> {
  const { sourcePath, destinationPath, mode, correct } = file;
  ensureDirectory(fs, destinationPath.slice(0, destinationPath.lastIndexOf("/")));

  const linkable = sameFilesystem(fs, sourcePath, destinationPath);
  if (mode === "move" && linkable && correct === undefined) {
    return { sourcePath, destinationPath, tempPath: null, mode, copyReason: null };
  }

  const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
  let copyReason: string | null = null;
  if (mode === "hardlink" && correct === undefined) {
    if (linkable) {
      try {
        fs.link(sourcePath, tempPath);
        return { sourcePath, destinationPath, tempPath, mode, copyReason: null };
      } catch (error) {
        copyReason = error instanceof Error ? error.message : String(error);
      }
    } else {
      copyReason = "The download and the library are on different filesystems";
    }
  }

  try {
    await fs.copyFile(sourcePath, tempPath);
  } catch (error) {
    discardFile(fs, tempPath);
    const action = mode === "move" ? "move" : "copy";
    throw new Error(`Failed to ${action} ${sourcePath} to ${destinationPath}`, { cause: error });
  }
  try {
    await correct?.(tempPath);
  } catch (error) {
    discardFile(fs, tempPath);
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The tags of ${sourcePath} could not be corrected: ${reason}`, {
      cause: error,
    });
  }
  return {
    sourcePath,
    destinationPath,
    tempPath,
    mode: mode === "move" ? "move" : "copy",
    copyReason,
  };
}

/** Write a sidecar beside its destination under a temporary name. */
async function stageSidecar(fs: ImportFs, { destinationPath, write }: Sidecar): Promise<StagedFile> {
  ensureDirectory(fs, destinationPath.slice(0, destinationPath.lastIndexOf("/")));
  const tempPath = `${destinationPath}.cevarr-tmp-${crypto.randomUUID()}`;
  try {
    await write(tempPath);
  } catch (error) {
    discardFile(fs, tempPath);
    throw new Error(`Failed to write ${destinationPath}`, { cause: error });
  }
  return {
    sourcePath: destinationPath,
    destinationPath,
    tempPath,
    mode: "copy",
    copyReason: null,
  };
}

/** Hands over every file as soon as it is staged, so that those before an error are known. */
async function stagePlan(
  fs: ImportFs,
  plan: PlacementPlan,
  keep: {
    readonly sidecar: (file: StagedFile) => void;
    readonly file: (file: StagedFile) => void;
  },
): Promise<void> {
  for (const sidecar of plan.sidecars ?? []) {
    // eslint-disable-next-line eslint/no-await-in-loop -- small files, one after the other
    keep.sidecar(await stageSidecar(fs, sidecar));
  }
  for (const placement of plan.placements) {
    // eslint-disable-next-line eslint/no-await-in-loop -- one copy at a time is easier on the disk
    keep.file(await stageFile(fs, placement));
  }
}

function discardStaged(fs: ImportFs, files: readonly StagedFile[]): void {
  for (const { tempPath } of files) {
    if (tempPath !== null) {
      discardFile(fs, tempPath);
    }
  }
}

function placeStaged(fs: ImportFs, file: StagedFile): void {
  const { sourcePath, destinationPath, tempPath, mode } = file;
  try {
    fs.rename(tempPath ?? sourcePath, destinationPath);
    if (tempPath !== null) {
      // Renaming a link onto another link of the same inode leaves both names.
      fs.rm(tempPath, { force: true });
    }
  } catch (error) {
    throw new Error(`Failed to ${mode} ${sourcePath} to ${destinationPath}`, { cause: error });
  }
}

/**
 * Puts every file in place, or takes back the ones that had nothing to replace. A source that
 * was moved over a kept file goes back too, as that file is about to take its place again.
 * `beforeReplacing` says whether it kept what is there.
 */
function placeAll(fs: ImportFs, files: readonly StagedFile[], beforeReplacing: (file: StagedFile) => boolean): void {
  const added: StagedFile[] = [];
  const movedOver: StagedFile[] = [];
  try {
    for (const file of files) {
      const isKept = isPresent(fs, file.destinationPath) ? beforeReplacing(file) : null;
      if (isKept === null) {
        added.push(file);
      }
      placeStaged(fs, file);
      if (isKept === true && file.tempPath === null) {
        movedOver.push(file);
      }
    }
  } catch (error) {
    for (const { sourcePath, destinationPath } of movedOver) {
      fs.rename(destinationPath, sourcePath);
    }
    for (const { sourcePath, destinationPath, tempPath } of added) {
      if (tempPath !== null) {
        discardFile(fs, destinationPath);
      } else if (isPresent(fs, destinationPath)) {
        fs.rename(destinationPath, sourcePath);
      }
    }
    throw error;
  }
}

function isSameFile(a: string, b: string): boolean {
  const left = lstatSync(a, { throwIfNoEntry: false });
  const right = lstatSync(b, { throwIfNoEntry: false });
  return left !== undefined && left.dev === right?.dev && left.ino === right.ino;
}

/** Nothing is awaited from the plan's last look to the placed files. */
function placePlan(
  fs: ImportFs,
  plan: PlacementPlan,
  {
    sidecars,
    staged,
    owner,
    recycle,
  }: {
    readonly sidecars: readonly StagedFile[];
    readonly staged: readonly StagedFile[];
    readonly owner: Owner;
    readonly recycle: RecycleBatch | null;
  },
): void {
  /** What is written over is kept, unless it is the same file under another name. */
  const beforeReplacing = ({ sourcePath, destinationPath, tempPath }: StagedFile): boolean => {
    const isSidecar = tempPath !== null && sidecars.some((file) => file.tempPath === tempPath);
    if (recycle === null || isSidecar || isSameFile(tempPath ?? sourcePath, destinationPath)) {
      return false;
    }
    recycle.keep(destinationPath);
    return true;
  };
  const kept = plan.recheck?.() ?? new Set<string>();
  discardStaged(
    fs,
    sidecars.filter((file) => kept.has(file.destinationPath)),
  );
  const placing = [...sidecars.filter((file) => !kept.has(file.destinationPath)), ...staged];
  const { journal } = plan;
  if (journal === undefined) {
    placeAll(fs, placing, beforeReplacing);
    return;
  }
  noteStaged(
    journal,
    owner,
    placing.flatMap(({ tempPath, destinationPath }) => (tempPath === null ? [] : [{ tempPath, destinationPath }])),
  );
  try {
    placeAll(fs, placing, beforeReplacing);
  } catch (error) {
    pruneJournal(journal);
    throw error;
  }
}

export interface ExecutePlanOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly fs: ImportFs;
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly mode: "hardlink" | "copy" | "move";
  readonly downloadId: number;
  /** The version the download is for, null for the item's own. */
  readonly versionId: number | null;
  readonly releaseTitle: string;
  readonly episodeId: number | null;
  readonly settings: { readonly template: string | null };
  /** Files not taken because what is on disk is better. */
  readonly leftOut?: number;
  /** Where the files of the download are, and so where those left out stay. */
  readonly sourcePath: string;
  /** Where the files it replaces go; null deletes them. */
  readonly recycle: RecycleBatch | null;
  /** Placements allowed past the better-file guard only because an open replacement request covered them. */
  readonly replacementOverrides?: ReadonlyMap<Placement, Loss> | undefined;
  readonly logger?: Logger | undefined;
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
  /** Source downloads of superseded files that satisfied an open replacement request (Rule 10/19). */
  readonly replacedDownloadIds: readonly number[];
  /** Open replacement requests resolved atomically by this import. */
  readonly resolvedReplacements: ResolvedReplacements;
  /** Why files were copied although hardlinks were asked for, else null. */
  readonly copyReason: string | null;
}

/**
 * Refuse a plan that would overwrite one of its own files, a file that belongs
 * to another item or one it does not cover. Runs before the disk is touched.
 */
function assertDestinationsFree(
  plan: PlacementPlan,
  itemId: number,
  { mediaFiles, rule }: { readonly mediaFiles: MediaFilesRepository; readonly rule: ReplaceRule },
): void {
  const destinations = new Set<string>();
  for (const { destinationPath, sourcePath } of plan.placements) {
    if (destinations.has(destinationPath)) {
      throw new Error(`Several files would be imported to ${destinationPath}`);
    }
    destinations.add(destinationPath);
    const owner = mediaFiles.findMediaFileByPath(destinationPath);
    if (owner !== null && owner.itemId !== itemId) {
      throw new Error(`${destinationPath} already belongs to item ${String(owner.itemId)}`);
    }
    if (rule.isTaken(destinationPath, sourcePath)) {
      throw new Error(`${destinationPath} holds a file this import does not replace`);
    }
  }
}

function ownerOf(downloads: DownloadRepository, item: number, download: number): Owner {
  return { item, download, grabbed: downloads.findDownload(download)?.grabbedAt ?? "" };
}

/** Copying takes time, in which the download or its item can be removed. */
function assertStillWanted(options: ExecutePlanOptions): void {
  const { downloads, library, item, downloadId, versionId } = options;
  const download = downloads.findDownload(downloadId);
  const current = library.findItemById(item.id);
  if (download === null || download.status === "deleted" || download.versionId !== versionId || current === null) {
    throw new Error(`Download ${String(downloadId)} was removed during its import`);
  }
  if (current.module !== item.module) {
    throw new Error(`"${item.title}" was moved to another library during the import. Import it again.`);
  }
}

/** Re-checks after copying that any worse placement still has an open replacement request (Rule 17). */
function assertReplacementOverridesOpen(plan: PlacementPlan, options: ExecutePlanOptions): void {
  const { replacementOverrides, db, item, versionId } = options;
  if (replacementOverrides === undefined || replacementOverrides.size === 0) {
    return;
  }
  const { remaining } = splitReplacedWorse(db, { item, download: { versionId } }, replacementOverrides);
  if (remaining.size > 0) {
    throw new BetterFilesError([...remaining.values()], plan.placements.length);
  }
}

/** Takes the files that made way off the disk, or to the recycle folder. */
function removeSuperseded(paths: readonly string[], { fs, recycle, logger }: ExecutePlanOptions): void {
  for (const path of paths) {
    try {
      if (recycle === null) {
        fs.unlink(path);
      } else {
        recycle.take(path);
      }
    } catch (error) {
      // Missing already, or it cannot be moved and stays where it is.
      logger?.warn("replaced file not removed", { path, error });
    }
  }
  recycle?.finish();
}

/** Removes the rows of the files that made way, keeping them with the files. */
function removeReplaced(replaced: readonly MediaFileRow[], options: ExecutePlanOptions): void {
  const { db, recycle } = options;
  if (recycle === null) {
    const mediaFiles = createMediaFilesRepository(db);
    for (const file of replaced) {
      mediaFiles.deleteMediaFile(file.id);
    }
    return;
  }
  const removed = replaced.map((file): RemovedRows | null => removeRows(db, "media_files", file.id));
  recycle.note(removed.filter((rows) => rows !== null));
}

/** Rows that were not stored leave the earlier files as they were. */
function orPutBack<Result>(recycle: RecycleBatch | null, store: () => Result): Result {
  try {
    return store();
  } catch (error) {
    recycle?.putBack();
    throw error;
  }
}

/**
 * Everything slow happens on temporary names first. From the last check to
 * the committed rows nothing else runs, so the library never shows half an import.
 */
export async function executePlan(plan: PlacementPlan, options: ExecutePlanOptions): Promise<ExecutePlanResult> {
  const { fs, db, downloads, library, item, module, mode, downloadId, versionId, releaseTitle, episodeId } = options;
  const { recycle } = options;
  const mediaFiles = createMediaFilesRepository(db);
  const currentRule = (allowed?: ReadonlySet<string>): ReplaceRule =>
    replaceRule({
      itemId: item.id,
      versionId,
      module,
      library,
      mediaFiles,
      placements: plan.placements,
      exists: (file) => isPresent(fs, file),
      ...(allowed === undefined ? {} : { allowed }),
    });
  let rule = currentRule();
  const initialReplaceable = replaceableKeys(mediaFiles, item.id, rule);
  assertDestinationsFree(plan, item.id, { mediaFiles, rule });

  const owner = ownerOf(downloads, item.id, downloadId);
  const sidecars: StagedFile[] = [];
  const staged: StagedFile[] = [];
  try {
    await stagePlan(fs, plan, {
      sidecar: (file) => {
        sidecars.push(file);
      },
      file: (file) => {
        staged.push(file);
      },
    });
    assertStillWanted(options);
    assertReplacementOverridesOpen(plan, options);
    // Recompute after staging so files deleted or re-linked during a slow copy are respected,
    // without widening replacement to files that were not quality-checked before staging.
    rule = currentRule(initialReplaceable);
    assertDestinationsFree(plan, item.id, { mediaFiles, rule });
    placePlan(fs, plan, { sidecars, staged, owner, recycle });
  } catch (error) {
    recycle?.putBack();
    discardStaged(fs, [...sidecars, ...staged]);
    plan.discard?.();
    throw error;
  }
  const usedMode = staged.find((file) => file.mode !== mode)?.mode ?? mode;
  const copyReason = staged.find((file) => file.copyReason !== null)?.copyReason ?? null;

  const sourceFiles = plan.placements.map((placement) => placement.sourcePath);
  const placedPaths = new Set(plan.placements.map((placement) => placement.destinationPath));

  /**
   * An item wanted as a whole is imported as a whole, so every earlier file of its
   * version is superseded. A series file is superseded only when this import covers all its episodes.
   */
  const isSuperseded = (file: MediaFileRow): boolean =>
    rule.mayReplace(file) &&
    (libraryFor(module).wantedAs === "item" ||
      placedPaths.has(file.path) ||
      mediaFiles.findEpisodeIds(file.id).length > 0);

  const correctedCount = plan.placements.filter((file) => file.correct !== undefined).length;

  const store = db.transaction(() => {
    const replaced = mediaFiles.findMediaFilesByItem(item.id).filter((file) => isSuperseded(file));
    const supersededEpisodes = new Map(replaced.map((file) => [file.id, rule.episodesOf(file)]));
    removeReplaced(replaced, options);

    const fileIds = new Map<Placement, number>();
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
        versionId,
      });
      for (const linkedEpisodeId of placement.episodeIds) {
        mediaFiles.linkEpisode({ mediaFileId: mediaFile.id, episodeId: linkedEpisodeId });
      }
      fileIds.set(placement, mediaFile.id);
      return mediaFile;
    });
    plan.record?.(fileIds);

    downloads.markImported(downloadId);
    const resolvedReplacements = resolveReplacementsForFiles(
      db,
      { itemId: item.id, files: plan.placements },
      versionId,
    );
    library.touchItem(item.id);
    downloads.createHistory({
      itemId: item.id,
      episodeId: episodeId ?? null,
      eventType: "import",
      data: {
        downloadId,
        releaseTitle,
        mode: usedMode,
        requestedMode: mode,
        fileCount: plan.placements.length,
        ...(correctedCount === 0 ? {} : { correctedCount }),
        ...(options.leftOut === undefined || options.leftOut === 0
          ? {}
          : { leftOutCount: options.leftOut, leftOutPath: options.sourcePath }),
      },
    });
    if (replaced.length > 0) {
      downloads.createHistory({
        itemId: item.id,
        episodeId: episodeId ?? null,
        eventType: "upgrade",
        data: { downloadId, releaseTitle, mode: usedMode, replacedFileCount: replaced.length },
      });
    }
    return { createdMediaFiles: created, superseded: replaced, supersededEpisodes, resolvedReplacements };
  });
  const { createdMediaFiles, superseded, supersededEpisodes, resolvedReplacements } = orPutBack(recycle, store);

  // The rows say now whose the files are.
  if (plan.journal !== undefined) {
    clearJournal(plan.journal, owner);
  }

  // A moved file that was copied keeps its source until the rows are committed.
  for (const { sourcePath, destinationPath, tempPath, mode: stagedAs } of staged) {
    if (stagedAs === "move" && tempPath !== null && sourcePath !== destinationPath) {
      discardFile(fs, sourcePath);
    }
  }

  // Old versions leave the disk last, once the new rows are committed.
  const removedPaths = superseded.map((file) => file.path).filter((path) => !placedPaths.has(path));
  removeSuperseded(removedPaths, options);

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

  const replacedDownloadIds = replacedDownloadIdsForSwap(resolvedReplacements, superseded, supersededEpisodes);
  return { importResult, removedPaths, replacedDownloadIds, resolvedReplacements, copyReason };
}
