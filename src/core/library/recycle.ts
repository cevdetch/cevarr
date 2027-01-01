import type { Database } from "bun:sqlite";
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { readCoreSettings } from "../core-settings";
import type { LibraryModule } from "../libraries";
import type { Logger } from "../logging";
import { isBelow } from "../media-servers/paths";
import type { JobDefinition } from "../modules";
import { packRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import type { SettingsService } from "../settings";
import { unlinkIfThere } from "./folders";
import { RECYCLE_FOLDER } from "./scan/files";

/**
 * Deleted and replaced library files wait in a hidden folder of their own root
 * folder, so that they are only renamed and can be put back until their time is up.
 */

/** Media servers pass over a folder with this file in it. */
const IGNORE_FILE = ".ignore";

/** Why files are in the recycle folder: their title or version was deleted, or an import replaced them. */
export type RecycleReason = "deleted" | "version" | "replaced";

export interface RecycleSubject {
  readonly module: LibraryModule;
  /** Null when the title goes too. */
  readonly itemId: number | null;
  readonly title: string;
  readonly reason: RecycleReason;
  /** Shared token linking titles deleted together so they can be put back together. */
  readonly batchGroup?: string | null | undefined;
}

export interface RecycleDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger?: Logger | undefined;
}

/** The files of one removal or import on their way to the recycle folder. */
export interface RecycleBatch {
  /** Moves a file there; false when it is not on disk. Throws a RecycleError when it cannot be moved. */
  readonly take: (file: string) => boolean;
  /** Keeps a file there that is about to be written over. */
  readonly keep: (file: string) => void;
  /** Drops a taken file from the batch and removes its recycled copy. */
  readonly discard: (file: string) => void;
  /** Notes the removed rows, so that they come back with the files. */
  readonly note: (removed: readonly RemovedRows[]) => void;
  /** Every file back to where it was. */
  readonly putBack: () => void;
  /** Its id, or null when no file was taken. */
  readonly finish: () => number | null;
}

/** Why a file did not get into the recycle folder, in words for the page. */
export class RecycleError extends Error {
  public override readonly name = "RecycleError";
}

export function recycleDays(settings: SettingsService): number {
  return readCoreSettings(settings).recycleDays;
}

function rootPaths(db: Database): readonly string[] {
  return db
    .query<{ path: string }, []>("SELECT path FROM root_folders")
    .all()
    .map((folder) => folder.path);
}

/** The root folder a file is in; its own folder when it is in none. */
function rootOf(roots: readonly string[], file: string): string {
  const [root] = roots.filter((folder) => isBelow(folder, file)).toSorted((a, b) => b.length - a.length);
  return root ?? path.dirname(file);
}

/** The recycle folder a waiting file is in, with the folder of its batch. */
function batchFolder(recycledPath: string, name: string): string | null {
  const end = `/${RECYCLE_FOLDER}/${name}`;
  const at = recycledPath.indexOf(`${end}/`);
  return at === -1 ? null : recycledPath.slice(0, at + end.length);
}

function removeEmptyTree(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyTree(path.join(folder, entry.name));
    }
  }
  if (readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
}

/** Takes the recycle folder away once nothing waits in it. */
function removeWhenEmpty(recycleFolder: string): void {
  try {
    if (readdirSync(recycleFolder).every((name) => name === IGNORE_FILE)) {
      rmSync(path.join(recycleFolder, IGNORE_FILE), { force: true });
      rmdirSync(recycleFolder);
    }
  } catch {
    // Gone already, or in use again.
  }
}

/** Removes the empty folders that files brought back leave behind. */
export function tidyBatch(recycledPaths: readonly string[], name: string): void {
  for (const folder of new Set(recycledPaths.map((file) => batchFolder(file, name)))) {
    if (folder !== null) {
      try {
        removeEmptyTree(folder);
      } catch {
        // Gone already.
      }
      removeWhenEmpty(path.dirname(folder));
    }
  }
}

function makeFolder(recycleFolder: string, folder: string): void {
  mkdirSync(folder, { recursive: true });
  const ignore = path.join(recycleFolder, IGNORE_FILE);
  if (lstatSync(ignore, { throwIfNoEntry: false }) === undefined) {
    writeFileSync(ignore, "");
  }
}

interface Taken {
  readonly from: string;
  readonly to: string;
  readonly rowId: number;
  readonly moved: boolean;
}

/** A second name for the file, so that its own is never without one; else the file itself is moved. */
function linkOrRename(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch {
    renameSync(from, to);
  }
}

/** Gives a file its own name again; false when it stays where it is. */
function returned({ from, to, moved }: Taken, logger: Logger | undefined): boolean {
  if (moved && lstatSync(from, { throwIfNoEntry: false }) !== undefined) {
    logger?.error("file left in the recycle folder because another file is at its path", {
      path: from,
      recycledPath: to,
    });
    return false;
  }
  try {
    mkdirSync(path.dirname(from), { recursive: true });
    renameSync(to, from);
    // Renaming a link onto another link of the same file leaves both names.
    rmSync(to, { force: true });
    return true;
  } catch (error) {
    logger?.error("file left in the recycle folder", { path: from, recycledPath: to, error });
    return false;
  }
}

interface BatchState {
  readonly db: Database;
  readonly logger: Logger | undefined;
  readonly id: number;
  readonly name: string;
  readonly roots: readonly string[];
  readonly taken: Taken[];
  readonly discarded: Taken[];
}

function bringIntoBatch(state: BatchState, file: string, mode: "take" | "keep"): boolean {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (found === undefined) {
    return false;
  }
  if (found.isDirectory()) {
    throw new RecycleError(`${file} is a folder, not a file.`);
  }
  const root = rootOf(state.roots, file);
  const recycleFolder = path.join(root, RECYCLE_FOLDER);
  const to = path.join(recycleFolder, state.name, path.relative(root, file));
  // The row goes first: a file moved without one could not be found again.
  const rowId = Number(
    state.db
      .query("INSERT INTO recycled_files (recycled_id, path, recycled_path, size) VALUES (?, ?, ?, ?)")
      .run(state.id, file, to, found.size).lastInsertRowid,
  );
  const move = mode === "take" ? renameSync : linkOrRename;
  try {
    makeFolder(recycleFolder, path.dirname(to));
    move(file, to);
  } catch (error) {
    state.db.query("DELETE FROM recycled_files WHERE id = ?").run(rowId);
    tidyBatch([to], state.name);
    const reason = error instanceof Error ? error.message : String(error);
    throw new RecycleError(`${file} could not be moved to the recycle folder: ${reason}.`, { cause: error });
  }
  state.taken.push({ from: file, to, rowId, moved: mode === "take" });
  return true;
}

function discardFromBatch(state: BatchState, file: string): void {
  const removed: Taken[] = [];
  for (let index = state.taken.length - 1; index >= 0; index -= 1) {
    const entry = state.taken[index];
    if (entry?.from === file) {
      state.taken.splice(index, 1);
      removed.push(entry);
    }
  }
  if (removed.length === 0) {
    return;
  }
  for (const entry of removed) {
    state.discarded.push(entry);
    state.db.query("DELETE FROM recycled_files WHERE id = ?").run(entry.rowId);
    rmSync(entry.to, { force: true });
  }
  tidyBatch(
    removed.map(({ to }) => to),
    state.name,
  );
}

function putBackBatch(state: BatchState): void {
  for (const entry of state.discarded) {
    state.db.query("DELETE FROM recycled_files WHERE id = ?").run(entry.rowId);
    rmSync(entry.to, { force: true });
  }
  const stuck: Taken[] = [];
  for (const file of state.taken.toReversed()) {
    if (returned(file, state.logger)) {
      state.db.query("DELETE FROM recycled_files WHERE id = ?").run(file.rowId);
    } else {
      stuck.push(file);
    }
  }
  const paths = [...state.taken, ...state.discarded].map(({ to }) => to);
  state.taken.splice(0, state.taken.length, ...stuck.toReversed());
  state.discarded.length = 0;
  // One that did not go back stays listed, so that it can be tried again.
  if (stuck.length === 0) {
    state.db.query("DELETE FROM recycled WHERE id = ?").run(state.id);
  }
  tidyBatch(paths, state.name);
}

/** Starts a batch; null while the recycle folder is turned off. */
export function openRecycle(deps: RecycleDeps, subject: RecycleSubject): RecycleBatch | null {
  const { db, settings, logger } = deps;
  if (recycleDays(settings) === 0) {
    return null;
  }
  const now = new Date().toISOString();
  const name = `${now.slice(0, 19).replaceAll(/[:-]/gu, "")}Z-${crypto.randomUUID().slice(0, 8)}`;
  const id = Number(
    db
      .query(
        "INSERT INTO recycled (module, item_id, title, reason, folder, batch_group, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(subject.module, subject.itemId, subject.title, subject.reason, name, subject.batchGroup ?? null, now)
      .lastInsertRowid,
  );
  const state: BatchState = { db, logger, id, name, roots: rootPaths(db), taken: [], discarded: [] };

  return {
    take: (file) => bringIntoBatch(state, file, "take"),
    keep: (file) => {
      bringIntoBatch(state, file, "keep");
    },
    discard: (file) => {
      discardFromBatch(state, file);
    },
    note: (removed) => {
      db.query("UPDATE recycled SET removed_rows = ? WHERE id = ?").run(packRows(removed), id);
    },
    putBack: () => {
      putBackBatch(state);
    },
    finish: () => {
      if (state.taken.length === 0) {
        db.query("DELETE FROM recycled WHERE id = ?").run(id);
        return null;
      }
      return id;
    },
  };
}

/**
 * Takes library files off the disk with the downloads they came from, into the
 * batch or for good. `list` is asked again after the wait for the download
 * client, as an import can have ended meanwhile.
 */
export async function clearFiles(
  batch: RecycleBatch | null,
  list: () => readonly string[],
  dropDownloads: () => Promise<void>,
): Promise<readonly string[]> {
  if (batch === null) {
    // Downloads first: library files are links to the same data, so the
    // client drops one link and the last one goes here.
    await dropDownloads();
    const files = list();
    for (const file of files) {
      unlinkIfThere(file);
    }
    return files;
  }
  try {
    // Files first: the client could delete one that is in the library itself.
    for (const file of list()) {
      batch.take(file);
    }
    await dropDownloads();
    const files = list();
    for (const file of files) {
      batch.take(file);
    }
    return files;
  } catch (error) {
    batch.putBack();
    throw error;
  }
}

export interface RecycledBatch {
  readonly id: number;
  readonly module: string;
  readonly itemId: number | null;
  readonly title: string;
  readonly reason: RecycleReason;
  readonly folder: string;
  readonly batchGroup: string | null;
  readonly createdAt: string;
  readonly files: number;
  readonly size: number;
  /** The path one of its files had. */
  readonly example: string;
}

/** What waits in the recycle folder, the newest first. */
export function listRecycled(db: Database): readonly RecycledBatch[] {
  return db
    .query<RecycledBatch, []>(
      `SELECT r.id, r.module, r.item_id AS itemId, r.title, r.reason, r.folder, r.batch_group AS batchGroup,
         r.created_at AS createdAt, COUNT(f.id) AS files, SUM(f.size) AS size, MIN(f.path) AS example
       FROM recycled r JOIN recycled_files f ON f.recycled_id = r.id
       GROUP BY r.id ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all();
}

/** Detaches a single-survivor batch from a bulk group so it acts as a standalone entry. */
export function clearRecycledBatchGroup(db: Database, id: number): void {
  db.query("UPDATE recycled SET batch_group = NULL WHERE id = ?").run(id);
}

async function removeFolder(folder: string, logger: Logger | undefined): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true });
    removeWhenEmpty(path.dirname(folder));
  } catch (error) {
    // The next run finds it by its date.
    logger?.warn("recycled files not deleted", { folder, error });
  }
}

/** Deletes one batch for good; false when it is gone already. */
export async function discardRecycled(
  { db, logger }: Pick<RecycleDeps, "db" | "logger">,
  id: number,
): Promise<boolean> {
  const batch = db.query<{ folder: string }, [number]>("SELECT folder FROM recycled WHERE id = ?").get(id);
  if (batch === null) {
    return false;
  }
  const files = db
    .query<{ path: string }, [number]>("SELECT recycled_path AS path FROM recycled_files WHERE recycled_id = ?")
    .all(id);
  // The row goes first, so that nothing is put back out of a folder that is being deleted.
  db.query("DELETE FROM recycled WHERE id = ?").run(id);
  const folders = new Set(files.map((file) => batchFolder(file.path, batch.folder)));
  await Promise.all(
    [...folders].map(async (folder) => {
      if (folder !== null) {
        await removeFolder(folder, logger);
      }
    }),
  );
  return true;
}

/** Deletes every waiting batch in a bulk group for good; returns how many batches were removed. */
export async function discardRecycledGroup(deps: Pick<RecycleDeps, "db" | "logger">, group: string): Promise<number> {
  const rows = deps.db
    .query<{ id: number }, [string]>("SELECT id FROM recycled WHERE batch_group = ? ORDER BY id ASC")
    .all(group);
  let removed = 0;
  for (const { id } of rows) {
    // eslint-disable-next-line eslint/no-await-in-loop -- removes one batch at a time cleanly
    if (await discardRecycled(deps, id)) {
      removed += 1;
    }
  }
  return removed;
}

const BATCH_NAME =
  /^(?<year>\d{4})(?<month>\d{2})(?<day>\d{2})T(?<hour>\d{2})(?<minute>\d{2})(?<second>\d{2})Z-[\da-f]{8}$/u;

/** When the folder of a batch was made, by its name; null for any other folder. */
function madeAt(name: string): string | null {
  return BATCH_NAME.test(name)
    ? name.replace(BATCH_NAME, "$<year>-$<month>-$<day>T$<hour>:$<minute>:$<second>.000Z")
    : null;
}

/** Folders of batches the database no longer knows, as after a restored backup. */
function strayFolders(db: Database, before: string): readonly string[] {
  const isKnown = db.query<{ id: number }, [string]>("SELECT id FROM recycled WHERE folder = ?");
  return rootPaths(db).flatMap((root) => {
    const recycleFolder = path.join(root, RECYCLE_FOLDER);
    if (lstatSync(recycleFolder, { throwIfNoEntry: false })?.isDirectory() !== true) {
      return [];
    }
    return readdirSync(recycleFolder)
      .filter((name) => {
        const made = madeAt(name);
        return made !== null && made <= before && isKnown.get(name) === null;
      })
      .map((name) => path.join(recycleFolder, name));
  });
}

/** Deletes for good what has waited longer than the days set. */
async function emptyRecycled({ db, settings, logger }: RecycleDeps): Promise<{ readonly deleted: number }> {
  const before = new Date(Date.now() - recycleDays(settings) * 24 * 60 * 60 * 1000).toISOString();
  const due = db.query<{ id: number }, [string]>("SELECT id FROM recycled WHERE created_at <= ?").all(before);
  const strays = strayFolders(db, before);
  for (const { id } of due) {
    // eslint-disable-next-line no-await-in-loop -- one after another, to be gentle to a disk others use
    await discardRecycled({ db, logger }, id);
  }
  for (const folder of strays) {
    // eslint-disable-next-line no-await-in-loop -- as above
    await removeFolder(folder, logger);
  }
  return { deleted: due.length + strays.length };
}

export const RECYCLE_JOB: JobDefinition = {
  name: "library.recycle",
  label: "Library: empty the recycle folder",
  intervalMs: 60 * 60 * 1000,
  handler: async (context): Promise<Record<string, unknown>> => {
    const result = await emptyRecycled(context);
    return { ...result };
  },
};
