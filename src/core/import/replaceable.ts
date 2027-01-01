import path from "node:path";
import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { LibraryRepository } from "../library/repository";
import { fileEpisodes, loadSeries } from "../releases/wanted";
import type { ImportFs } from "./executor";
import type { Placement, PlacementPlan } from "./planner";
import type { MediaFilesRepository } from "./repository";
import type { MediaFileRow } from "./types";

export function isPresent(fs: Pick<ImportFs, "stat">, file: string): boolean {
  try {
    fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

/** What an import may overwrite or remove. */
export interface ReplaceRule {
  /** Whether the file is of the same version and the import covers every episode it holds. */
  readonly mayReplace: (file: MediaFileRow) => boolean;
  /** Whether a file that must be kept is at the destination. */
  readonly isTaken: (destination: string, sourcePath: string) => boolean;
  /** Episodes held by a file (from links and filename); empty for whole items. */
  readonly episodesOf: (file: MediaFileRow) => readonly number[];
}

function fileKey(file: MediaFileRow): string {
  return `${String(file.id)}\0${file.path}\0${file.importedAt}\0${String(file.size)}\0${file.quality ?? ""}`;
}

/** Captures the files allowed to be replaced before a slow copy so recomputing can only narrow them. */
export function replaceableKeys(
  mediaFiles: MediaFilesRepository,
  itemId: number,
  rule: ReplaceRule,
): ReadonlySet<string> {
  return new Set(
    mediaFiles
      .findMediaFilesByItem(itemId)
      .filter((file) => rule.mayReplace(file))
      .map((file) => fileKey(file)),
  );
}

export function replaceRule(context: {
  readonly itemId: number;
  /** The version the import is for; files of any other stay. */
  readonly versionId: number | null;
  readonly module: LibraryModule;
  readonly library: LibraryRepository;
  readonly mediaFiles: MediaFilesRepository;
  readonly placements: readonly Placement[];
  readonly exists: (file: string) => boolean;
  /** When set, only files in this initial snapshot may still be replaced after staging. */
  readonly allowed?: ReadonlySet<string>;
}): ReplaceRule {
  const { itemId, versionId, module, library, mediaFiles, placements, exists, allowed } = context;
  // An item wanted as a whole is replaced as a whole.
  if (libraryFor(module).wantedAs === "item") {
    const mayReplace = (file: MediaFileRow): boolean =>
      file.versionId === versionId && (allowed === undefined || allowed.has(fileKey(file)));
    return {
      mayReplace,
      isTaken: (destination) => {
        const row = mediaFiles.findMediaFileByPath(destination);
        return row !== null && (row.itemId !== itemId || !mayReplace(row));
      },
      episodesOf: () => [],
    };
  }
  const series = loadSeries(library, itemId);
  const imported = new Set(placements.flatMap((placement) => placement.episodeIds));
  const episodesOf = (file: MediaFileRow): readonly number[] =>
    fileEpisodes({ ...file, episodeIds: mediaFiles.findEpisodeIds(file.id) }, series);
  const heldById = new Map<number, readonly number[]>();
  const keptByOthers = new Set<number>();
  for (const existing of mediaFiles.findMediaFilesByItem(itemId)) {
    if (existing.versionId !== versionId) {
      continue;
    }
    const held = episodesOf(existing);
    heldById.set(existing.id, held);
    if (held.length > 0 && held.every((id) => !imported.has(id)) && exists(existing.path)) {
      for (const id of held) {
        keptByOthers.add(id);
      }
    }
  }
  const mayReplace = (file: MediaFileRow): boolean => {
    if (file.versionId !== versionId || (allowed !== undefined && !allowed.has(fileKey(file)))) {
      return false;
    }
    const held = heldById.get(file.id) ?? episodesOf(file);
    // A file that holds no known episode is never covered; a multi-episode file goes once every episode is covered.
    return held.some((id) => imported.has(id)) && held.every((id) => imported.has(id) || keptByOthers.has(id));
  };
  return {
    mayReplace,
    isTaken: (destination, sourcePath): boolean => {
      const row = mediaFiles.findMediaFileByPath(destination);
      if (row !== null) {
        return row.itemId !== itemId || !mayReplace(row);
      }
      return destination !== sourcePath && exists(destination);
    },
    episodesOf: (file) => heldById.get(file.id) ?? episodesOf(file),
  };
}

/** A name beside the file that still reads as the same episodes. */
function numbered(file: string, copy: number): string {
  const extension = path.extname(file);
  return `${file.slice(0, file.length - extension.length)} (${String(copy)})${extension}`;
}

/** The plan with a free name for each file whose destination holds a file to keep. */
export function besideKeptFiles(
  plan: PlacementPlan,
  rule: ReplaceRule,
  context: { readonly itemId: number; readonly mediaFiles: MediaFilesRepository },
): PlacementPlan {
  const destinations = plan.placements.map((placement) => placement.destinationPath);
  const used = new Set(destinations);
  const placements = plan.placements.map((placement) => {
    const { destinationPath, relativePath, sourcePath } = placement;
    const owner = context.mediaFiles.findMediaFileByPath(destinationPath);
    // Another item's file, and two files for one name, stop the import instead.
    if (
      (owner !== null && owner.itemId !== context.itemId) ||
      destinations.indexOf(destinationPath) !== destinations.lastIndexOf(destinationPath) ||
      !rule.isTaken(destinationPath, sourcePath)
    ) {
      return placement;
    }
    let copy = 2;
    while (used.has(numbered(destinationPath, copy)) || rule.isTaken(numbered(destinationPath, copy), sourcePath)) {
      copy += 1;
    }
    used.add(numbered(destinationPath, copy));
    return {
      sourcePath,
      destinationPath: numbered(destinationPath, copy),
      relativePath: numbered(relativePath, copy),
      mode: placement.mode,
      quality: placement.quality,
      episodeIds: placement.episodeIds,
      correct: placement.correct,
    };
  });
  return { ...plan, placements };
}
