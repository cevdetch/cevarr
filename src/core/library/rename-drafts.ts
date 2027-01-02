import type { Database } from "bun:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { isInPlaceFile } from "../downloads/imported-files";
import type { ImportedFileIndex } from "../downloads/imported-files";
import { isAudioName } from "../import/audio/collect";
import { AUDIOBOOK_EXTENSIONS } from "../import/books/audiobook";
import { EBOOK_EXTENSIONS } from "../import/books/ebook";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { LIBRARY_MODULES } from "../libraries";
import type { LibraryDefinition } from "../libraries";
import { isBelow } from "../media-servers/paths";
import { ownFolders, rootOf, rootsOf } from "./move";
import {
  assertRenames,
  filesBeside,
  hasTemporaryFile,
  isThere,
  MoveRefusedError,
  readTree,
  titleFolder,
} from "./move-files";
import type { MovedFile } from "./move-files";
import type { FileNamer } from "./rename-names";
import type { ItemRow } from "./repository";
import { VIDEOS } from "./scan/files";
import { COPY } from "./version-names";

const IN_PLACE = "It is the download file itself and cannot be renamed.";

/** What is renamed below one root folder. */
export interface RenamePart {
  readonly root: string;
  readonly files: readonly MovedFile[];
  /** Folders to remove once they are empty. */
  readonly folders: readonly string[];
}

/** What is below a root folder, as the plan is made. */
export interface Draft {
  readonly root: string;
  readonly moves: Map<string, string>;
  readonly folders: Set<string>;
}

/** The title (or formats of one book) a plan is for. */
export interface Subject {
  readonly db: Database;
  readonly items: readonly ItemRow[];
  readonly isWholeTitle: boolean;
  /** Its listed files, but for those whose episode or track is not known, mapped to each file's media kind. */
  readonly mediaByFile: ReadonlyMap<string, LibraryDefinition["media"]>;
  readonly imported: ImportedFileIndex;
}

/** A file and the place its name would give it. */
export interface Wish {
  readonly file: string;
  readonly root: string;
  readonly to: string;
}

function isBookFile(name: string): boolean {
  const extension = path.extname(name).slice(1).toLowerCase();
  return EBOOK_EXTENSIONS.has(extension) || AUDIOBOOK_EXTENSIONS.has(extension);
}

export function mediaMatcher(media: LibraryDefinition["media"]): (name: string) => boolean {
  if (media === "audio") {
    return isAudioName;
  }
  return media === "text" || media === "speech" ? isBookFile : VIDEOS.isWanted;
}

/** Whether a file has its name but for the number an import adds when that name is taken. */
function isNumberedCopy(file: string, to: string): boolean {
  const { dir, name, ext } = path.parse(file);
  const copy = COPY.exec(name)?.[0];
  return copy !== undefined && path.join(dir, `${name.slice(0, -copy.length)}${ext}`) === to && isThere(to);
}

/** The new places of a media file and of what lies beside it, or why it keeps its name. */
function withCompanions(
  db: Database,
  {
    filePath,
    to,
    isMediaFile,
  }: { readonly filePath: string; readonly to: string; readonly isMediaFile: (name: string) => boolean },
): readonly MovedFile[] | string {
  const stem = path.parse(filePath).name.length;
  const next = to.slice(0, to.length - path.extname(to).length);
  const files = [
    { from: filePath, to },
    ...filesBeside(filePath, isMediaFile).map((file) => ({
      from: file,
      to: `${next}${path.basename(file).slice(stem)}`,
    })),
  ];
  const taken = files.find((file) => file.from !== file.to && isThere(file.to));
  if (taken !== undefined) {
    return `${path.basename(taken.to)} is there already.`;
  }
  return createMediaFilesRepository(db).findMediaFileByPath(to) === null
    ? files.filter((file) => file.from !== file.to)
    : `${path.basename(to)} is listed as another file already.`;
}

/** Where each file would go, and why some go nowhere. */
export function wishesOf(
  db: Database,
  rows: readonly MediaFileRow[],
  { nameOf, imported }: { readonly nameOf: FileNamer; readonly imported: ImportedFileIndex },
): { readonly wishes: readonly Wish[]; readonly reasons: Map<string, string> } {
  const roots = rootsOf(db, LIBRARY_MODULES);
  const reasons = new Map<string, string>();
  const wishes: Wish[] = [];
  for (const row of rows) {
    const root = rootOf(roots, row.path);
    const named = nameOf(row);
    if (root === null) {
      reasons.set(row.path, "It is not below a root folder.");
    } else if (!isThere(row.path)) {
      reasons.set(row.path, "It is not on disk. Check that its disk is mounted.");
    } else if (isInPlaceFile(imported, row.path)) {
      reasons.set(row.path, IN_PLACE);
    } else if ("reason" in named) {
      reasons.set(row.path, named.reason);
    } else {
      wishes.push({ file: row.path, root, to: path.join(root, named.name) });
    }
  }
  return { wishes, reasons };
}

const EMPTY_MOVES: ReadonlyMap<string, string> = new Map();

function movesConflict(
  existing: { readonly moves: ReadonlyMap<string, string>; readonly targets: ReadonlyMap<string, string> },
  incoming: readonly MovedFile[],
): string | null {
  const seenMoves = new Map<string, string>();
  const seenTargets = new Map<string, string>();
  for (const { from, to } of incoming) {
    const priorTo = existing.moves.get(from) ?? seenMoves.get(from);
    if (priorTo !== undefined && priorTo !== to) {
      return "Another file of this title would get the same name.";
    }
    const priorFrom = existing.targets.get(to) ?? seenTargets.get(to);
    if (priorFrom !== undefined && priorFrom !== from) {
      return `Two files of this title would both become ${path.basename(to)}.`;
    }
    seenMoves.set(from, to);
    seenTargets.set(to, from);
  }
  return null;
}

/** The renames that can be done, by root folder; the others get a reason. */
export function draftsOf(
  db: Database,
  wishes: readonly Wish[],
  { reasons, isMediaFile }: { readonly reasons: Map<string, string>; readonly isMediaFile: (name: string) => boolean },
): Iterable<Draft> {
  const drafts = new Map<string, Draft>();
  const targetsByRoot = new Map<string, Map<string, string>>();
  const open = wishes.filter(({ file, to }) => file !== to && !isNumberedCopy(file, to));
  for (const { file, root, to } of open) {
    const isShared = wishes.some((other) => other.file !== file && other.to === to);
    const found = isShared
      ? "Another file of this title would get the same name."
      : withCompanions(db, { filePath: file, to, isMediaFile });
    if (typeof found === "string") {
      reasons.set(file, found);
      continue;
    }
    const existing = drafts.get(root);
    const existingTargets = targetsByRoot.get(root);
    const conflict = movesConflict(
      { moves: existing?.moves ?? EMPTY_MOVES, targets: existingTargets ?? EMPTY_MOVES },
      found,
    );
    if (conflict !== null) {
      reasons.set(file, conflict);
      continue;
    }
    const draft = existing ?? { root, moves: new Map<string, string>(), folders: new Set<string>() };
    const targets = existingTargets ?? new Map<string, string>();
    drafts.set(root, draft);
    targetsByRoot.set(root, targets);
    draft.folders.add(path.dirname(file));
    for (const move of found) {
      draft.moves.set(move.from, move.to);
      targets.set(move.to, move.from);
    }
  }
  return drafts.values();
}

export function mergeConflict(groupDrafts: ReadonlyMap<string, Draft>, itemDrafts: readonly Draft[]): string | null {
  for (const draft of itemDrafts) {
    const existing = groupDrafts.get(draft.root);
    if (existing === undefined) {
      continue;
    }
    const targets = new Map([...existing.moves].map(([from, to]) => [to, from]));
    const conflict = movesConflict(
      { moves: existing.moves, targets },
      [...draft.moves].map(([from, to]) => ({ from, to })),
    );
    if (conflict !== null) {
      return conflict;
    }
  }
  return null;
}

export function mergeDrafts(
  collection: { readonly groupDrafts: Map<string, Draft>; readonly draftItemIds: Map<string, Set<number>> },
  itemId: number,
  itemDrafts: readonly Draft[],
): void {
  const { groupDrafts, draftItemIds } = collection;
  for (const draft of itemDrafts) {
    const target = groupDrafts.get(draft.root) ?? {
      root: draft.root,
      moves: new Map<string, string>(),
      folders: new Set<string>(),
    };
    groupDrafts.set(draft.root, target);
    for (const [from, to] of draft.moves) {
      target.moves.set(from, to);
    }
    for (const folder of draft.folders) {
      target.folders.add(folder);
    }
    const owners = draftItemIds.get(draft.root) ?? new Set<number>();
    owners.add(itemId);
    draftItemIds.set(draft.root, owners);
  }
}

/** The place of the rest of a folder: beside the videos of its own folder, or else where the title goes. */
function placeOfRest(file: string, places: ReadonlyMap<string, string | null>): string | null {
  for (let folder = path.dirname(file); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    const to = places.get(folder);
    if (to !== undefined) {
      return to === null ? null : path.join(to, path.relative(folder, file));
    }
  }
  return null;
}

/** The new folder of a title whose files all go to the same one; null when it stays or they part. */
function newFolder(
  folder: string,
  { root, moves }: Draft,
  mediaByFile: ReadonlyMap<string, LibraryDefinition["media"]>,
): string | null {
  const targets = new Set(
    [...mediaByFile]
      .filter(([file]) => isBelow(folder, file))
      .map(([file, media]) => {
        const to = moves.get(file);
        return to === undefined ? null : titleFolder(root, to, media);
      }),
  );
  const [target = null] = targets;
  const isApart = target !== null && target !== folder && !isBelow(folder, target) && !isBelow(target, folder);
  return targets.size === 1 && isApart ? target : null;
}

function companionCollision(
  to: string,
  state: { readonly takenByMove: boolean; readonly takenOnDisk: boolean; readonly takenInDb: boolean },
): string | null {
  if (state.takenInDb) {
    return `${path.basename(to)} is listed as another file already.`;
  }
  if (state.takenByMove) {
    return `Two files of this title would both become ${path.basename(to)}.`;
  }
  return state.takenOnDisk ? `${path.basename(to)} is there already.` : null;
}

function areIdenticalFiles(left: string, right: string): boolean {
  const leftStat = lstatSync(left, { throwIfNoEntry: false });
  const rightStat = lstatSync(right, { throwIfNoEntry: false });
  if (leftStat?.isFile() !== true || rightStat?.isFile() !== true || leftStat.size !== rightStat.size) {
    return false;
  }
  return leftStat.size === 0 || readFileSync(left).equals(readFileSync(right));
}

function planCompanionMove(
  file: string,
  state: {
    readonly to: string;
    readonly isWholeTitle: boolean;
    readonly imported: ImportedFileIndex;
    readonly listed: ReturnType<typeof createMediaFilesRepository>;
    readonly taken: ReadonlySet<string>;
    readonly restByTarget: ReadonlyMap<string, string>;
  },
): "skip" | "move" {
  const { to, isWholeTitle, imported, listed, taken, restByTarget } = state;
  if (isWholeTitle && isInPlaceFile(imported, file)) {
    throw new MoveRefusedError(IN_PLACE);
  }
  const takenOnDisk = isThere(to);
  const takenInDb = listed.findMediaFileByPath(to) !== null;
  const firstCompanion = restByTarget.get(to);
  if (
    isWholeTitle &&
    !takenOnDisk &&
    !takenInDb &&
    firstCompanion !== undefined &&
    areIdenticalFiles(firstCompanion, file)
  ) {
    return "skip";
  }
  const collision = companionCollision(to, { takenByMove: taken.has(to), takenOnDisk, takenInDb });
  if (collision !== null) {
    if (isWholeTitle) {
      throw new MoveRefusedError(collision);
    }
    return "skip";
  }
  return "move";
}

/** Takes along what else lies in the folder of a title, such as its poster or cover, when all its files leave it. */
function addRest({ db, items, isWholeTitle, mediaByFile, imported }: Subject, draft: Draft): void {
  const { root, moves, folders } = draft;
  const isOwn = ownFolders(db, items);
  const listed = createMediaFilesRepository(db);
  const files = [...moves].filter(([from]) => mediaByFile.has(from));
  const titleFolders = new Set(
    files.flatMap(([from]) => {
      const media = mediaByFile.get(from);
      return media === undefined ? [] : (titleFolder(root, from, media) ?? []);
    }),
  );
  const taken = new Set(moves.values());
  const restByTarget = new Map<string, string>();
  for (const folder of [...titleFolders].toSorted()) {
    const target = newFolder(folder, draft, mediaByFile);
    if (target === null || !isOwn(folder)) {
      continue;
    }
    const places = new Map<string, string | null>([[folder, target]]);
    for (const [from, to] of files.filter(([file]) => path.dirname(file) !== folder)) {
      const before = path.dirname(from);
      const after = path.dirname(to);
      places.set(before, (places.get(before) ?? after) === after ? after : null);
    }
    const tree = readTree(folder);
    for (const file of tree.files.toSorted().filter((found) => !moves.has(found))) {
      const to = placeOfRest(file, places);
      if (to === null) {
        continue;
      }
      if (planCompanionMove(file, { to, isWholeTitle, imported, listed, taken, restByTarget }) === "skip") {
        continue;
      }
      moves.set(file, to);
      taken.add(to);
      restByTarget.set(to, file);
    }
    for (const inside of tree.folders) {
      folders.add(inside);
    }
  }
}

export function assertNoImport(files: readonly MovedFile[]): void {
  for (const folder of new Set(files.flatMap(({ from, to }) => [path.dirname(from), path.dirname(to)]))) {
    if (isThere(folder) && hasTemporaryFile(folder)) {
      throw new MoveRefusedError(`An import is writing in ${folder} right now. Try again when it is done.`);
    }
  }
}

export function finished(subject: Subject, draft: Draft): RenamePart {
  addRest(subject, draft);
  const files = [...draft.moves].map(([from, to]) => ({ from, to })).toSorted((a, b) => (a.from < b.from ? -1 : 1));
  assertRenames(files, draft.root);
  assertNoImport(files);
  return { root: draft.root, files, folders: [...draft.folders] };
}
