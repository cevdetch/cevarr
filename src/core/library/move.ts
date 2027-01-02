import type { Database } from "bun:sqlite";
import path from "node:path";
import { createDownloadRepository } from "../downloads/repository";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { isBelow, withoutSlash } from "../media-servers/paths";
import type { PublishEvent } from "../modules";
import { createReleasesRepository } from "../releases";
import type { UndoMovePayload } from "../undo";
import {
  assertRenames,
  filesBeside,
  isThere,
  MoveRefusedError,
  readTree,
  removeEmptyFolders,
  renameAll,
  seriesFolder,
} from "./move-files";
import type { MovedFile } from "./move-files";
import { createLibraryRepository } from "./repository";
import type { ItemRow, RootFolderRow } from "./repository";
import { closestProfile } from "./migrate/profiles";
import { usualProfileId } from "./scan/add";
import { createVersionsRepository } from "./versions";

export interface MoveTarget {
  readonly module: LibraryModule;
  /** Null when the library has no root folder, which is enough for a series without files. */
  readonly folder: RootFolderRow | null;
  /** Where single files go instead of their usual place, by present path. */
  readonly places?: ReadonlyMap<string, string>;
}

export interface MovePlan {
  /** The root folder of the target; "" without files. */
  readonly root: string;
  readonly files: readonly MovedFile[];
  /** Listed videos an interrupted move already took to their new place. */
  readonly arrived: readonly MovedFile[];
  /** Folders to remove once they are empty, each with its root folder. */
  readonly folders: readonly { readonly path: string; readonly root: string }[];
}

export function rootsOf(db: Database, modules: readonly LibraryModule[]): readonly string[] {
  const library = createLibraryRepository(db);
  return modules.flatMap((module) => library.findRootFolders(module).map((folder) => withoutSlash(folder.path)));
}

export function rootOf(roots: readonly string[], file: string): string | null {
  const holding = roots.filter((root) => isBelow(root, file));
  return holding.toSorted((a, b) => b.length - a.length)[0] ?? null;
}

/** Whether everything in the folder belongs to the item (or items), as far as Cevarr knows. */
export function ownFolders(db: Database, item: ItemRow | readonly ItemRow[]): (folder: string) => boolean {
  const ids = JSON.stringify("id" in item ? [item.id] : item.map(({ id }) => id));
  // "0" is the character after "/", so this is everything below the folder, by the index.
  const others = db.query<{ found: number }, [string, string, string]>(
    "SELECT 1 AS found FROM media_files WHERE item_id NOT IN (SELECT value FROM json_each(?)) AND path > ? AND path < ? LIMIT 1",
  );
  const roots = rootsOf(db, LIBRARY_MODULES);
  return (folder) =>
    others.get(ids, `${folder}/`, `${folder}0`) === null &&
    !roots.some((root) => root === folder || isBelow(folder, root));
}

interface Found {
  readonly root: string;
  readonly files: readonly string[];
  readonly folders: readonly string[];
}

/** What moves along with a video: its series folder, or what carries its name where others share the folder. */
function around(video: string, root: string, isOwn: (folder: string) => boolean): Found {
  const folder = seriesFolder(root, video);
  if (folder !== null && isOwn(folder)) {
    return isThere(folder) ? { root, ...readTree(folder) } : { root, files: [], folders: [] };
  }
  if (!isThere(video)) {
    return { root, files: [], folders: [] };
  }
  return { root, files: [video, ...filesBeside(video)], folders: [path.dirname(video)] };
}

function assertUnlisted(db: Database, videos: readonly MediaFileRow[], moves: readonly MovedFile[]): void {
  const mediaFiles = createMediaFilesRepository(db);
  const listed = new Set(videos.map((video) => video.path));
  const taken = moves.find(({ from, to }) => listed.has(from) && mediaFiles.findMediaFileByPath(to) !== null);
  if (taken !== undefined) {
    throw new MoveRefusedError(`${taken.to} is listed as another file already.`);
  }
}

/** What a move would do. Throws a MoveRefusedError with the reason when it cannot be done. */
export function planMove(db: Database, item: ItemRow, target: MoveTarget): MovePlan {
  const videos = createMediaFilesRepository(db).findMediaFilesByItem(item.id);
  const label = libraryFor(target.module).longLabel;
  if (videos.length === 0) {
    return { root: "", files: [], arrived: [], folders: [] };
  }
  if (target.folder === null) {
    throw new MoveRefusedError(`${label} has no root folder. Add one in Settings → Root folders.`);
  }
  const root = withoutSlash(target.folder.path);
  const roots = isLibraryModule(item.module) ? rootsOf(db, [item.module]) : [];
  const isOwn = ownFolders(db, item);
  const files = new Map<string, string>();
  const folders = new Map<string, string>();
  const read = new Set<string>();
  const arrived: MovedFile[] = [];
  for (const { path: video } of videos) {
    const from = rootOf(roots, video);
    if (from === null) {
      throw new MoveRefusedError(`${video} is not below a root folder of the library the series is in.`);
    }
    const placeOf = (file: string): string => target.places?.get(file) ?? path.join(root, path.relative(from, file));
    const key = seriesFolder(from, video) ?? video;
    if (!read.has(key) || !files.has(video)) {
      read.add(key);
      const found = around(video, from, isOwn);
      for (const file of found.files) {
        files.set(file, placeOf(file));
      }
      for (const folder of found.folders) {
        folders.set(folder, found.root);
      }
    }
    if (!files.has(video)) {
      const to = placeOf(video);
      if (!isThere(to)) {
        throw new MoveRefusedError(`${video} is not on disk. Check that its disk is mounted.`);
      }
      arrived.push({ from: video, to });
    }
  }
  const moves = [...files].map(([from, to]) => ({ from, to })).toSorted((a, b) => (a.from < b.from ? -1 : 1));
  assertRenames(moves, root);
  assertUnlisted(db, videos, [...moves, ...arrived]);
  return {
    root,
    files: moves,
    arrived,
    folders: [...folders].map(([folder, from]) => ({ path: folder, root: from })),
  };
}

/** Points the rows of the moved files at their new place, for files in the root folders of these libraries. */
export function storeMoves(
  db: Database,
  moves: readonly MovedFile[],
  modules: readonly LibraryModule[] = LIBRARY_MODULES,
): void {
  const roots = rootsOf(db, modules);
  const video = db.query("UPDATE media_files SET path = ?, relative_path = ? WHERE path = ?");
  const stale = db.query("DELETE FROM subtitle_files WHERE path = ?");
  const subtitle = db.query("UPDATE subtitle_files SET path = ? WHERE path = ?");
  const subtitledVideo = db.query("UPDATE subtitle_files SET video_path = ? WHERE video_path = ?");
  for (const { from, to } of moves) {
    video.run(to, path.relative(rootOf(roots, to) ?? path.dirname(to), to), from);
    // Nothing was at the new place, so a row that names it is out of date.
    stale.run(to);
    subtitle.run(to, from);
    subtitledVideo.run(to, from);
  }
}

/** Gives each further version a profile of the library it is in now: a known one, or the most like its own. */
function adaptVersions(
  db: Database,
  {
    itemId,
    module,
    known,
  }: {
    readonly itemId: number;
    readonly module: LibraryModule;
    readonly known: ReadonlyMap<number, number | null> | undefined;
  },
): void {
  const versions = createVersionsRepository(db);
  const releases = createReleasesRepository(db);
  const profiles = releases.listQualityProfilesByMediaType(module);
  for (const { id, qualityProfileId } of versions.ofItems([itemId])) {
    const before = known?.get(id) ?? null;
    const own = qualityProfileId === null ? null : releases.findQualityProfile(qualityProfileId);
    if (profiles.some((profile) => profile.id === before)) {
      versions.update(id, { qualityProfileId: before });
    } else if (own !== null) {
      versions.update(id, { qualityProfileId: closestProfile(own, profiles, usualProfileId(releases, module)) });
    }
  }
}

export interface MoveRequest {
  readonly item: ItemRow;
  readonly target: MoveTarget;
  readonly profileId: number | null;
  /** The profiles the further versions had there before, by version. */
  readonly versionProfiles?: ReadonlyMap<number, number | null>;
  /** Adds the history row. */
  readonly record: (moved: number) => void;
}

/** Moves a series to another library with its files. Nothing is awaited, so no import comes in between. */
export function moveItem(
  deps: { readonly db: Database; readonly publish?: PublishEvent | undefined },
  { item, target, profileId, versionProfiles, record }: MoveRequest,
): readonly MovedFile[] {
  const { db, publish } = deps;
  const plan = planMove(db, item, target);
  const moves = [...plan.files, ...plan.arrived];
  const store = db.transaction(() => {
    storeMoves(db, moves, [target.module]);
    adaptVersions(db, { itemId: item.id, module: target.module, known: versionProfiles });
    db.query(
      "UPDATE items SET module = ?, root_folder_id = ?, quality_profile_id = ?, updated_at = ? WHERE id = ?",
    ).run(target.module, target.folder?.id ?? null, profileId, new Date().toISOString(), item.id);
    record(moves.length);
  });
  renameAll(plan.files, { root: plan.root, record: store });
  for (const { path: folder, root } of plan.folders) {
    removeEmptyFolders([folder], root);
  }
  if (moves.length > 0) {
    publish?.("media.moved", { itemId: item.id, files: moves });
  }
  return moves;
}

/** Adds "moved" to the history of the series. */
export function recordMoved(
  db: Database,
  { itemId, from, to, files }: { itemId: number; from: LibraryModule; to: LibraryModule; files: number },
): void {
  createDownloadRepository(db).createHistory({
    itemId,
    episodeId: null,
    eventType: "moved",
    data: { from: libraryFor(from).longLabel, to: libraryFor(to).longLabel, files },
  });
}

/** Why a move can no longer be taken back, or null while it can. The files are looked at only when it is. */
export function moveUndoRefusal(db: Database, snapshot: UndoMovePayload): string | null {
  const library = createLibraryRepository(db);
  const item = library.findItemById(snapshot.itemId);
  if (item?.module !== snapshot.to || item.providerId !== snapshot.providerId) {
    return `"${snapshot.title}" was removed or moved after that. Nothing was changed.`;
  }
  const { rootFolderId, from } = snapshot;
  return rootFolderId === null || library.findRootFolders(from).some(({ id }) => id === rootFolderId)
    ? null
    : `The folder "${snapshot.title}" came from is no longer a root folder of ${libraryFor(from).longLabel}. Nothing was changed.`;
}

/** Takes a move back: the files to where they were, later ones to the folder the series came from. */
export function undoMove(
  deps: { readonly db: Database; readonly publish?: PublishEvent | undefined },
  snapshot: UndoMovePayload,
  record: () => void,
): void {
  const { db } = deps;
  const refusal = moveUndoRefusal(db, snapshot);
  const library = createLibraryRepository(db);
  const item = library.findItemById(snapshot.itemId);
  if (refusal !== null || item === null) {
    throw new MoveRefusedError(refusal ?? "Nothing was changed.");
  }
  const folders = library.findRootFolders(snapshot.from);
  const folder = folders.find(({ id }) => id === snapshot.rootFolderId) ?? folders[0] ?? null;
  const profile = createReleasesRepository(db)
    .listQualityProfilesByMediaType(snapshot.from)
    .find(({ id }) => id === snapshot.qualityProfileId);
  moveItem(deps, {
    item,
    target: { module: snapshot.from, folder, places: snapshot.places },
    profileId: profile?.id ?? null,
    versionProfiles: snapshot.versionProfiles,
    record,
  });
}
