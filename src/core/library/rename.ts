import type { Database } from "bun:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { importedFileIndex, isInPlaceFile } from "../downloads/imported-files";
import type { ImportedFileIndex } from "../downloads/imported-files";
import { createDownloadRepository } from "../downloads/repository";
import { isAudioName } from "../import/audio/collect";
import { AUDIOBOOK_EXTENSIONS } from "../import/books/audiobook";
import { EBOOK_EXTENSIONS } from "../import/books/ebook";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryDefinition } from "../libraries";
import { isBelow } from "../media-servers/paths";
import type { PublishEvent } from "../modules";
import { ownFolders, rootOf, rootsOf, storeMoves } from "./move";
import {
  assertRenames,
  filesBeside,
  hasTemporaryFile,
  isThere,
  MoveRefusedError,
  readTree,
  removeEmptyFolders,
  renameAll,
  titleFolder,
} from "./move-files";
import type { MovedFile } from "./move-files";
import { NO_EPISODE, NO_TRACK, renameNamer } from "./rename-names";
import type { FileNamer, NamerInput } from "./rename-names";
import { createLibraryRepository } from "./repository";
import type { ItemRow } from "./repository";
import { VIDEOS } from "./scan/files";
import { COPY } from "./version-names";

/** Gives files of the library the names an import would give them now. */

/** A file that keeps its name, and why. */
interface KeptFile {
  readonly path: string;
  readonly reason: string;
}

/** What is renamed below one root folder. */
interface RenamePart {
  readonly root: string;
  readonly files: readonly MovedFile[];
  /** Folders to remove once they are empty. */
  readonly folders: readonly string[];
}

export interface RenamePlan {
  readonly item: ItemRow;
  readonly parts: readonly RenamePart[];
  readonly kept: readonly KeptFile[];
}

/** A renamed file. */
interface RenamedFile extends MovedFile {
  /** Tells a listed file from a later one with the same name; null for what lay beside it. */
  readonly importedAt: string | null;
}

/** The files of a title as they were renamed. */
export interface RenamedTitle {
  readonly itemId: number;
  readonly module: string;
  /** Tells the title apart, since a row id can be used again. */
  readonly providerId: string;
  readonly title: string;
  readonly parts: readonly { readonly root: string; readonly files: readonly RenamedFile[] }[];
}

interface RenameDeps {
  readonly db: Database;
  readonly publish?: PublishEvent | undefined;
}

const IN_PLACE = "It is the download file itself and cannot be renamed.";

/** Whether this kind of library supports renaming its existing files. */
export function isRenameableMedia(media: LibraryDefinition["media"]): boolean {
  return media === "video" || media === "audio" || media === "text" || media === "speech";
}

function isBookFile(name: string): boolean {
  const extension = path.extname(name).slice(1).toLowerCase();
  return EBOOK_EXTENSIONS.has(extension) || AUDIOBOOK_EXTENSIONS.has(extension);
}

function mediaMatcher(media: LibraryDefinition["media"]): (name: string) => boolean {
  if (media === "audio") {
    return isAudioName;
  }
  return media === "text" || media === "speech" ? isBookFile : VIDEOS.isWanted;
}

function unlinkedReasonOf(media: LibraryDefinition["media"]): string | null {
  if (media === "video") {
    return NO_EPISODE;
  }
  return media === "audio" ? NO_TRACK : null;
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

/** The title a plan is for. */
interface Subject {
  readonly db: Database;
  readonly item: ItemRow;
  readonly media: LibraryDefinition["media"];
  /** Its listed files, but for those whose episode or track is not known: they follow the others. */
  readonly named: readonly string[];
  readonly imported: ImportedFileIndex;
}

/** What is below a root folder, as the plan is made. */
interface Draft {
  readonly root: string;
  readonly moves: Map<string, string>;
  readonly folders: Set<string>;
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
  { named, media }: { readonly named: readonly string[]; readonly media: LibraryDefinition["media"] },
): string | null {
  const targets = new Set(
    named
      .filter((file) => isBelow(folder, file))
      .map((file) => {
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
function addRest({ db, item, media, named, imported }: Subject, draft: Draft): void {
  const { root, moves, folders } = draft;
  const isOwn = ownFolders(db, item);
  const isWholeTitle = media !== "video";
  const listed = createMediaFilesRepository(db);
  const files = [...moves].filter(([from]) => named.includes(from));
  const titleFolders = new Set(files.flatMap(([from]) => titleFolder(root, from, media) ?? []));
  for (const folder of titleFolders) {
    const target = newFolder(folder, draft, { named, media });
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
    const taken = new Set(moves.values());
    const restByTarget = new Map<string, string>();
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

function assertNoImport(files: readonly MovedFile[]): void {
  for (const folder of new Set(files.flatMap(({ from, to }) => [path.dirname(from), path.dirname(to)]))) {
    if (isThere(folder) && hasTemporaryFile(folder)) {
      throw new MoveRefusedError(`An import is writing in ${folder} right now. Try again when it is done.`);
    }
  }
}

function finished(subject: Subject, draft: Draft): RenamePart {
  addRest(subject, draft);
  const files = [...draft.moves].map(([from, to]) => ({ from, to })).toSorted((a, b) => (a.from < b.from ? -1 : 1));
  assertRenames(files, draft.root);
  assertNoImport(files);
  return { root: draft.root, files, folders: [...draft.folders] };
}

/** A file and the place its name would give it. */
interface Wish {
  readonly file: string;
  readonly root: string;
  readonly to: string;
}

/** Where each file would go, and why some go nowhere. */
function wishesOf(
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

/** The renames that can be done, by root folder; the others get a reason. */
function draftsOf(
  db: Database,
  wishes: readonly Wish[],
  { reasons, isMediaFile }: { readonly reasons: Map<string, string>; readonly isMediaFile: (name: string) => boolean },
): Iterable<Draft> {
  const drafts = new Map<string, Draft>();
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
    const draft = drafts.get(root) ?? { root, moves: new Map<string, string>(), folders: new Set<string>() };
    drafts.set(root, draft);
    draft.folders.add(path.dirname(file));
    for (const move of found) {
      draft.moves.set(move.from, move.to);
    }
  }
  return drafts.values();
}

function keptList(reasons: ReadonlyMap<string, string>, moved: ReadonlySet<string>): readonly KeptFile[] {
  return [...reasons].filter(([file]) => !moved.has(file)).map(([file, reason]) => ({ path: file, reason }));
}

function planFiles(
  db: Database,
  {
    input,
    rows,
    imported,
  }: { readonly input: NamerInput; readonly rows: readonly MediaFileRow[]; readonly imported: ImportedFileIndex },
): RenamePlan {
  const { item, module } = input;
  const { media } = libraryFor(module);
  const unlinkedReason = unlinkedReasonOf(media);
  const isWholeTitle = media !== "video";
  const { wishes, reasons } = wishesOf(db, rows, { nameOf: renameNamer(db, input, rows), imported });
  const drafts = [...draftsOf(db, wishes, { reasons, isMediaFile: mediaMatcher(media) })];
  const hasStopReason = [...reasons.values()].some((reason) => reason !== unlinkedReason);
  if (isWholeTitle && hasStopReason) {
    return { item, parts: [], kept: keptList(reasons, new Set()) };
  }
  const named = rows.map((row) => row.path).filter((file) => reasons.get(file) !== unlinkedReason);
  const parts: RenamePart[] = [];
  for (const draft of drafts) {
    try {
      parts.push(finished({ db, item, media, named, imported }, draft));
    } catch (error) {
      if (!(error instanceof MoveRefusedError)) {
        throw error;
      }
      for (const file of named.filter((name) => draft.moves.has(name))) {
        reasons.set(file, error.message);
      }
    }
  }
  if (isWholeTitle && parts.length < drafts.length) {
    return { item, parts: [], kept: keptList(reasons, new Set()) };
  }
  const moved = new Set(parts.flatMap(({ files }) => files.map(({ from }) => from)));
  return { item, parts, kept: keptList(reasons, moved) };
}

/** What renaming a title would do. Changes nothing. */
export function planRename(
  db: Database,
  {
    item,
    template,
    imported,
  }: { readonly item: ItemRow; readonly template: string | null; readonly imported?: ImportedFileIndex },
): RenamePlan {
  const { module } = item;
  const rows = createMediaFilesRepository(db).findMediaFilesByItem(item.id);
  if (!isLibraryModule(module) || !isRenameableMedia(libraryFor(module).media) || rows.length === 0) {
    return { item, parts: [], kept: [] };
  }
  try {
    return planFiles(db, { input: { item, module, template }, rows, imported: imported ?? importedFileIndex(db) });
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) {
      throw error;
    }
    const reason = `Its folder could not be read (${String(error.code)}).`;
    return { item, parts: [], kept: rows.map((row) => ({ path: row.path, reason })) };
  }
}

/** Renames one title as planned. Nothing is awaited, so no import comes in between. */
export function renameTitle({ db, publish }: RenameDeps, { item, parts }: RenamePlan): RenamedTitle {
  const mediaFiles = createMediaFilesRepository(db);
  const done: RenamedTitle["parts"][number][] = [];
  for (const { root, files, folders } of parts) {
    const renamed = files.map((file) => ({
      ...file,
      importedAt: mediaFiles.findMediaFileByPath(file.from)?.importedAt ?? null,
    }));
    const listedCount = renamed.filter(({ importedAt }) => importedAt !== null).length;
    const record = db.transaction(() => {
      storeMoves(db, files);
      createDownloadRepository(db).createHistory({
        itemId: item.id,
        episodeId: null,
        eventType: "renamed",
        data: { files: listedCount },
      });
    });
    renameAll(files, { root, record });
    removeEmptyFolders(folders, root);
    publish?.("media.moved", { itemId: item.id, files });
    done.push({ root, files: renamed });
  }
  return { itemId: item.id, module: item.module, providerId: item.providerId, title: item.title, parts: done };
}

/** Whether the title and its listed files are still as the rename left them. */
export function isRenameCurrent(db: Database, title: RenamedTitle): boolean {
  const mediaFiles = createMediaFilesRepository(db);
  const current = createLibraryRepository(db).findItemById(title.itemId);
  return (
    current?.module === title.module &&
    current.providerId === title.providerId &&
    title.parts.every(({ files }) =>
      files.every(
        ({ to, importedAt }) => importedAt === null || mediaFiles.findMediaFileByPath(to)?.importedAt === importedAt,
      ),
    )
  );
}

/** Gives the files of a title their former names back. Throws a MoveRefusedError when they cannot have them. */
export function undoRename({ db, publish }: RenameDeps, title: RenamedTitle, record: () => void): void {
  if (!isRenameCurrent(db, title)) {
    throw new MoveRefusedError(`The files of "${title.title}" were changed after that.`);
  }
  // What came along and is gone since, such as a deleted subtitle, holds nothing up.
  const parts = title.parts.map(({ root, files }) => ({
    root,
    files: files
      .filter(({ to, importedAt }) => importedAt !== null || isThere(to))
      .map(({ from, to }) => ({ from: to, to: from })),
  }));
  for (const { root, files } of parts) {
    const gone = files.find(({ from }) => !isThere(from));
    if (gone !== undefined) {
      throw new MoveRefusedError(`${gone.from} is not on disk. Check that its disk is mounted.`);
    }
    assertRenames(files, root);
    assertNoImport(files);
  }
  for (const [index, { root, files }] of parts.entries()) {
    const store = db.transaction(() => {
      storeMoves(db, files);
      if (index === 0) {
        record();
      }
    });
    renameAll(files, { root, record: store });
    removeEmptyFolders(
      files.map(({ from }) => path.dirname(from)),
      root,
    );
    publish?.("media.moved", { itemId: title.itemId, files });
  }
}
