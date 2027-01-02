import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import path from "node:path";
import { isTemporaryFile } from "../import/executor";
import type { LibraryDefinition } from "../libraries";
import { isBelow } from "../media-servers/paths";
import { VIDEOS } from "./scan/files";

/** Which files belong to a series on disk, and moving them by renaming. */

export interface MovedFile {
  readonly from: string;
  readonly to: string;
}

/** Why nothing is moved, in words for the page. */
export class MoveRefusedError extends Error {
  public override readonly name = "MoveRefusedError";
}

const OTHER_FILESYSTEM =
  "The two folders are on different filesystems or mounts, so the files would have to be copied and would no longer share their data with the downloads.";

const SEASON_FOLDER = /^(?:(?:season|series|staffel|saison|s)[ ._-]*\d+|specials)$/iu;
/** "CD1", "Disc 2 - Live" */
export const DISC_FOLDER = /^(?:cd|dis[ck])[\s._-]*\d{1,2}(?![\p{L}\p{N}])/iu;
const BOOK_DISC_FOLDER = /^(?:cd|dis[ck]|part|pt)[\s._-]*\d{1,3}(?![\p{L}\p{N}])/iu;

function partFolder(media: LibraryDefinition["media"]): RegExp | null {
  if (media === "audio") {
    return DISC_FOLDER;
  }
  if (media === "speech") {
    return BOOK_DISC_FOLDER;
  }
  return media === "video" ? SEASON_FOLDER : null;
}

/** The folder of a title that holds this file; null when it lies in the root folder itself. */
export function titleFolder(root: string, file: string, media: LibraryDefinition["media"]): string | null {
  const folder = path.dirname(file);
  if (!isBelow(root, folder)) {
    return null;
  }
  const parent = path.dirname(folder);
  const part = partFolder(media);
  return part !== null && part.test(path.basename(folder)) && isBelow(root, parent) ? parent : folder;
}

/** The folder of a series that holds this video; null when it lies in the root folder itself. */
export function seriesFolder(root: string, video: string): string | null {
  return titleFolder(root, video, "video");
}

export interface Tree {
  readonly files: readonly string[];
  readonly folders: readonly string[];
}

/** Everything in a folder. Links and the like are refused, as they can point beside the move. */
export function readTree(folder: string): Tree {
  const files: string[] = [];
  const folders: string[] = [folder];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const found = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      const inside = readTree(found);
      files.push(...inside.files);
      folders.push(...inside.folders);
    } else if (!entry.isFile()) {
      throw new MoveRefusedError(`${found} is a link or a special file. Move or remove it first.`);
    } else if (isTemporaryFile(entry.name)) {
      throw new MoveRefusedError(`An import is writing ${found} right now. Try again when it is done.`);
    } else {
      files.push(found);
    }
  }
  return { files, folders };
}

/** Whether an import is writing in this folder. */
export function hasTemporaryFile(folder: string): boolean {
  return readdirSync(folder).some((name) => isTemporaryFile(name));
}

function stemOf(name: string): string {
  return path.parse(name).name;
}

function carries(name: string, stem: string): boolean {
  return name.startsWith(`${stem}.`) || name.startsWith(`${stem}-`);
}

/** The files beside a media file that carry its name, such as subtitles or lyrics; longer sibling names are not its own. */
export function filesBeside(file: string, isMediaFile: (name: string) => boolean = VIDEOS.isWanted): readonly string[] {
  const folder = path.dirname(file);
  const stem = stemOf(path.basename(file));
  const names = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const longer = names
    .filter((name) => isMediaFile(name))
    .map((name) => stemOf(name))
    .filter((other) => other.length > stem.length && other.startsWith(stem));
  return names
    .filter((name) => !isMediaFile(name) && !isTemporaryFile(name))
    .filter((name) => carries(name, stem) && !longer.some((other) => carries(name, other)))
    .map((name) => path.join(folder, name));
}

export function isThere(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** Refuses a move that cannot be done by renaming alone. */
export function assertRenames(files: readonly MovedFile[], root: string): void {
  const target = statSync(root, { throwIfNoEntry: false });
  if (target?.isDirectory() !== true) {
    throw new MoveRefusedError(`The folder ${root} does not exist.`);
  }
  const seen = new Set<string>();
  for (const { from, to } of files) {
    if (seen.has(to)) {
      throw new MoveRefusedError(`Two files of this title would both become ${path.basename(to)}.`);
    }
    seen.add(to);
    if (lstatSync(from).dev !== target.dev) {
      throw new MoveRefusedError(OTHER_FILESYSTEM);
    }
    if (isThere(to)) {
      throw new MoveRefusedError(`${to} is there already.`);
    }
  }
}

/** Removes these folders where they are empty, and the empty ones above them up to the root folder. */
export function removeEmptyFolders(folders: Iterable<string>, root: string): void {
  // The deepest first, so that a folder is empty once its turn comes.
  for (const folder of [...new Set(folders)].toSorted((a, b) => b.length - a.length)) {
    let current = folder;
    try {
      while (isBelow(root, current)) {
        rmdirSync(current);
        current = path.dirname(current);
      }
    } catch {
      // Still in use, or gone already.
    }
  }
}

export interface RenameBatch {
  readonly root: string;
  readonly files: readonly MovedFile[];
}

function putBackBatches(done: readonly { readonly root: string; readonly file: MovedFile }[]): void {
  for (const { file } of done.toReversed()) {
    renameSync(file.to, file.from);
  }
  for (const [root, items] of Map.groupBy(done, ({ root: batchRoot }) => batchRoot)) {
    removeEmptyFolders(
      items.map(({ file }) => path.dirname(file.to)),
      root,
    );
  }
}

/** Renames every batch's files and then runs `record`; if any of it fails, all files are back in their place. */
export function renameBatches(
  batches: readonly RenameBatch[],
  options: {
    readonly record: () => void;
    readonly rename?: (from: string, to: string) => void;
  },
): void {
  const { record, rename = renameSync } = options;
  const done: { readonly root: string; readonly file: MovedFile }[] = [];
  let createdTarget: { readonly folder: string; readonly root: string } | null = null;
  try {
    for (const { root, files } of batches) {
      for (const file of files) {
        createdTarget = { folder: path.dirname(file.to), root };
        mkdirSync(createdTarget.folder, { recursive: true });
        rename(file.from, file.to);
        done.push({ root, file });
        createdTarget = null;
      }
    }
    record();
  } catch (error) {
    putBackBatches(done);
    if (createdTarget !== null) {
      removeEmptyFolders([createdTarget.folder], createdTarget.root);
    }
    // Two mounts of one filesystem look the same until a file is renamed.
    if (error instanceof Error && "code" in error && error.code === "EXDEV") {
      throw new MoveRefusedError(OTHER_FILESYSTEM, { cause: error });
    }
    throw error;
  }
}

/** Renames every file and then runs `record`; if any of it fails, all files are back in their place. */
export function renameAll(
  files: readonly MovedFile[],
  options: {
    readonly root: string;
    readonly record: () => void;
    readonly rename?: (from: string, to: string) => void;
  },
): void {
  const { root, record, rename } = options;
  renameBatches([{ root, files }], { record, ...(rename === undefined ? {} : { rename }) });
}
