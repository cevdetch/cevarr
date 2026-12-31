import type { Database } from "bun:sqlite";
import path from "node:path";
import { createDownloadRepository } from "../downloads/repository";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { inOrder, namesQuality, videoName } from "../import/video-name";
import type { HeldEpisodes } from "../import/video-name";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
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
  seriesFolder,
} from "./move-files";
import type { MovedFile } from "./move-files";
import { createLibraryRepository } from "./repository";
import type { ItemRow } from "./repository";
import { COPY } from "./version-names";
import { createVersionsRepository } from "./versions";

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

const NO_EPISODE = "It is not linked to an episode.";
const NO_QUALITY = "Its quality is not known, and the name would say so.";

/** Finds the name each listed file of a title would get, below its root folder. */
function namer(
  db: Database,
  {
    item,
    module,
    template,
  }: { readonly item: ItemRow; readonly module: LibraryModule; readonly template: string | null },
): (file: MediaFileRow) => { readonly name: string } | { readonly reason: string } {
  const library = createLibraryRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  const versions = new Map(
    createVersionsRepository(db)
      .ofItems([item.id])
      .map(({ id, name }) => [id, name]),
  );
  const hasEpisodes = libraryFor(module).wantedAs === "episodes";
  const rows = hasEpisodes ? library.findEpisodesBySeries(item.id) : [];
  const episodes = new Map(rows.map((episode) => [episode.id, episode]));
  const seasons = hasEpisodes ? library.findSeasonsBySeries(item.id) : [];
  const seasonNumbers = new Map(seasons.map((season) => [season.id, season.seasonNumber]));

  function heldBy(file: MediaFileRow): HeldEpisodes | null {
    const linked = mediaFiles.findEpisodeIds(file.id).flatMap((id) => episodes.get(id) ?? []);
    const [first, ...rest] = inOrder(linked, seasonNumbers);
    return first === undefined
      ? null
      : { linked: [first, ...rest], seasonNumber: seasonNumbers.get(first.seasonId) ?? 0 };
  }

  return (file) => {
    const held = heldBy(file);
    if (hasEpisodes && held === null) {
      return { reason: NO_EPISODE };
    }
    if ((file.quality ?? "") === "" && namesQuality(module, template)) {
      return { reason: NO_QUALITY };
    }
    const name = videoName({
      item,
      module,
      episodes: held,
      quality: file.quality,
      extension: path.extname(file.path).slice(1),
      template,
      version: file.versionId === null ? null : (versions.get(file.versionId) ?? null),
    });
    return { name };
  };
}

/** Whether a file has its name but for the number an import adds when that name is taken. */
function isNumberedCopy(file: string, to: string): boolean {
  const { dir, name, ext } = path.parse(file);
  const copy = COPY.exec(name)?.[0];
  return copy !== undefined && path.join(dir, `${name.slice(0, -copy.length)}${ext}`) === to && isThere(to);
}

/** The new places of a video and of what lies beside it, or why it keeps its name. */
function withCompanions(db: Database, video: string, to: string): readonly MovedFile[] | string {
  const stem = path.parse(video).name.length;
  const next = to.slice(0, to.length - path.extname(to).length);
  const files = [
    { from: video, to },
    ...filesBeside(video).map((file) => ({ from: file, to: `${next}${path.basename(file).slice(stem)}` })),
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
  /** Its listed files, but for those no episode is known of: they follow the others. */
  readonly named: readonly string[];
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
function newFolder(folder: string, { root, moves }: Draft, named: readonly string[]): string | null {
  const targets = new Set(
    named
      .filter((file) => isBelow(folder, file))
      .map((file) => {
        const to = moves.get(file);
        return to === undefined ? null : seriesFolder(root, to);
      }),
  );
  const [target = null] = targets;
  const isApart = target !== null && target !== folder && !isBelow(folder, target) && !isBelow(target, folder);
  return targets.size === 1 && isApart ? target : null;
}

/** Takes along what else lies in the folder of a title, such as its poster, when all its videos leave it. */
function addRest({ db, item, named }: Subject, draft: Draft): void {
  const { root, moves, folders } = draft;
  const isOwn = ownFolders(db, item);
  const listed = createMediaFilesRepository(db);
  const videos = [...moves].filter(([from]) => named.includes(from));
  const titleFolders = new Set(videos.flatMap(([from]) => seriesFolder(root, from) ?? []));
  for (const folder of titleFolders) {
    const target = newFolder(folder, draft, named);
    if (target === null || !isOwn(folder)) {
      continue;
    }
    const places = new Map<string, string | null>([[folder, target]]);
    for (const [from, to] of videos.filter(([file]) => path.dirname(file) !== folder)) {
      const before = path.dirname(from);
      const after = path.dirname(to);
      places.set(before, (places.get(before) ?? after) === after ? after : null);
    }
    const tree = readTree(folder);
    const taken = new Set(moves.values());
    for (const file of tree.files.filter((found) => !moves.has(found))) {
      const to = placeOfRest(file, places);
      if (to !== null && !taken.has(to) && !isThere(to) && listed.findMediaFileByPath(to) === null) {
        moves.set(file, to);
        taken.add(to);
      }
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
  nameOf: ReturnType<typeof namer>,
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
    } else if ("reason" in named) {
      reasons.set(row.path, named.reason);
    } else {
      wishes.push({ file: row.path, root, to: path.join(root, named.name) });
    }
  }
  return { wishes, reasons };
}

/** The renames that can be done, by root folder; the others get a reason. */
function draftsOf(db: Database, wishes: readonly Wish[], reasons: Map<string, string>): Iterable<Draft> {
  const drafts = new Map<string, Draft>();
  const open = wishes.filter(({ file, to }) => file !== to && !isNumberedCopy(file, to));
  for (const { file, root, to } of open) {
    const isShared = wishes.some((other) => other.file !== file && other.to === to);
    const found = isShared ? "Another file of this title would get the same name." : withCompanions(db, file, to);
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

function planFiles(
  db: Database,
  { item, module, template }: Parameters<typeof namer>[1],
  rows: readonly MediaFileRow[],
): RenamePlan {
  const { wishes, reasons } = wishesOf(db, rows, namer(db, { item, module, template }));
  const drafts = [...draftsOf(db, wishes, reasons)];
  const named = rows.map((row) => row.path).filter((file) => reasons.get(file) !== NO_EPISODE);
  const parts: RenamePart[] = [];
  for (const draft of drafts) {
    try {
      parts.push(finished({ db, item, named }, draft));
    } catch (error) {
      if (!(error instanceof MoveRefusedError)) {
        throw error;
      }
      for (const file of named.filter((name) => draft.moves.has(name))) {
        reasons.set(file, error.message);
      }
    }
  }
  const moved = new Set(parts.flatMap(({ files }) => files.map(({ from }) => from)));
  return {
    item,
    parts,
    kept: [...reasons].filter(([file]) => !moved.has(file)).map(([file, reason]) => ({ path: file, reason })),
  };
}

/** What renaming a title would do. Changes nothing. */
export function planRename(db: Database, item: ItemRow, template: string | null): RenamePlan {
  const { module } = item;
  const rows = createMediaFilesRepository(db).findMediaFilesByItem(item.id);
  if (!isLibraryModule(module) || libraryFor(module).media !== "video" || rows.length === 0) {
    return { item, parts: [], kept: [] };
  }
  try {
    return planFiles(db, { item, module, template }, rows);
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
    const videos = renamed.filter(({ importedAt }) => importedAt !== null).length;
    const record = db.transaction(() => {
      storeMoves(db, files);
      createDownloadRepository(db).createHistory({
        itemId: item.id,
        episodeId: null,
        eventType: "renamed",
        data: { files: videos },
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
