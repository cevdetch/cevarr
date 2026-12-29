import type { Database } from "bun:sqlite";
import { readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createMediaFilesRepository } from "../import/repository";
import type { LibraryModule } from "../libraries";
import { forEachLimited } from "../limited";
import { isBelow } from "../media-servers/paths";
import type { JobDefinition, ModuleContext } from "../modules";

/** Finding library files that were deleted outside Cevarr. */

const GONE_FILES_JOB = "library.files";

/** Files looked at side by side; more only keeps a slow disk busy. */
const LOOKS_AT_ONCE = 8;

/** A library folder that looks like a disk that is not there. */
export interface AbsentFolder {
  readonly module: LibraryModule;
  readonly path: string;
  /** The files listed below it. */
  readonly files: number;
}

interface ListedFile {
  readonly id: number;
  readonly itemId: number;
  readonly path: string;
}

type Deps = Pick<ModuleContext, "db" | "library" | "downloads" | "logger" | "publish">;

/** Only a clear answer of the disk counts; a file that cannot be read is there. */
function saysGone(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function isGone(file: string): Promise<boolean> {
  try {
    await stat(file);
    return false;
  } catch (error) {
    return saysGone(error);
  }
}

function isGoneNow(file: string): boolean {
  try {
    statSync(file);
    return false;
  } catch (error) {
    return saysGone(error);
  }
}

function hasContent(folder: string): boolean {
  try {
    return readdirSync(folder).length > 0;
  } catch {
    return false;
  }
}

/**
 * Whether the disk of the folder seems to be missing: nothing is in it, or
 * several titles lost every file at the same time.
 */
function looksAbsent(folder: string, listed: readonly ListedFile[], gone: readonly ListedFile[]): boolean {
  if (gone.length === 0) {
    return false;
  }
  const titles = new Set(gone.map(({ itemId }) => itemId));
  return !hasContent(folder) || (gone.length === listed.length && titles.size > 1);
}

/** The listed files by the root folder they are in; those in none cannot be judged and are left out. */
function filesByRoot(
  { db, library }: Deps,
  modules: readonly LibraryModule[],
): readonly { readonly module: LibraryModule; readonly root: string; readonly files: readonly ListedFile[] }[] {
  const find = db.query<ListedFile, [string]>(
    `SELECT m.id, m.item_id AS itemId, m.path FROM media_files m
     JOIN items i ON i.id = m.item_id WHERE i.module = ? ORDER BY m.path`,
  );
  return modules.flatMap((module) => {
    const roots = library
      .findRootFolders(module)
      .map((folder) => folder.path)
      .toSorted((a, b) => b.length - a.length);
    const groups = Map.groupBy(find.all(module), (file) => roots.find((root) => isBelow(root, file.path)));
    return [...groups].flatMap(([root, files]) => (root === undefined ? [] : [{ module, root, files }]));
  });
}

/** Takes the files of one title off the list and says so in its history. */
function forget({ db, library, downloads, publish }: Deps, itemId: number, files: readonly ListedFile[]): void {
  const mediaFiles = createMediaFilesRepository(db);
  const paths = files.map((file) => file.path);
  const episodes = files.flatMap(({ id }) => mediaFiles.findEpisodeIds(id));
  db.transaction(() => {
    for (const { id } of files) {
      mediaFiles.deleteMediaFile(id);
    }
    downloads.createHistory({
      itemId,
      episodeId: episodes.length === 1 ? (episodes[0] ?? null) : null,
      eventType: "file_gone",
      data: { files: files.length, fileName: path.basename(paths[0] ?? "") },
    });
    library.touchItem(itemId);
  })();
  publish?.("media.deleted", { itemId, paths });
}

/** Compares the listed files with the disk, so a title without its files counts as missing. */
async function forgetGoneFiles(
  deps: Deps,
  modules: readonly LibraryModule[],
): Promise<{ readonly gone: number; readonly absent: readonly AbsentFolder[] }> {
  const absent: AbsentFolder[] = [];
  let count = 0;
  for (const { module, root, files } of filesByRoot(deps, modules)) {
    const suspects = new Set<number>();
    // eslint-disable-next-line no-await-in-loop -- one folder at a time, as each may be on another disk
    await forEachLimited(files, LOOKS_AT_ONCE, async (file) => {
      if (await isGone(file.path)) {
        suspects.add(file.id);
      }
    });
    // From here on nothing is awaited, so neither an import nor a move comes in between.
    const listed = new Map(filesByRoot(deps, [module]).flatMap((group) => group.files.map((file) => [file.id, file])));
    const gone = [...suspects].flatMap((id) => {
      const file = listed.get(id);
      return file !== undefined && isGoneNow(file.path) ? [file] : [];
    });
    if (looksAbsent(root, files, gone)) {
      absent.push({ module, path: root, files: files.length });
      deps.logger.warn("library folder looks absent, its files stay listed", { path: root, files: files.length });
    } else {
      for (const [itemId, ofItem] of Map.groupBy(gone, (file) => file.itemId)) {
        forget(deps, itemId, ofItem);
        deps.logger.info("library files are gone from disk", { itemId, files: ofItem.length });
      }
      count += gone.length;
    }
  }
  return { gone: count, absent };
}

export function goneFilesJob(modules: readonly LibraryModule[]): JobDefinition {
  return {
    name: GONE_FILES_JOB,
    label: "Library: look for deleted files",
    intervalMs: 60 * 60 * 1000,
    handler: async (context): Promise<Record<string, unknown>> => {
      const result = await forgetGoneFiles(context, modules);
      return { ...result };
    },
  };
}

/** The library folders the last check found absent. */
export function absentFolders(db: Readonly<Database>): readonly AbsentFolder[] {
  return db
    .query<AbsentFolder, [string]>(
      `SELECT folder.value ->> 'module' AS module, folder.value ->> 'path' AS path, folder.value ->> 'files' AS files
       FROM (SELECT stats FROM job_runs WHERE job_name = ? AND status = 'success' ORDER BY id DESC LIMIT 1) AS last,
         json_each(last.stats, '$.absent') AS folder`,
    )
    .all(GONE_FILES_JOB);
}
