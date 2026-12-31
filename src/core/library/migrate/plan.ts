import type { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import path from "node:path";
import { forEachLimited } from "../../limited";
import { libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import { elsewhereReason, itemElsewhere } from "../elsewhere";
import type { LibraryRepository } from "../repository";
import type { FoundFile } from "../scan/files";
import type { FindScanner } from "../scan/scanner";
import { findVersion } from "../version-names";
import { movedPath } from "./paths";
import type { TakeOver } from "./take-over";
import type { OldFile, OldLibrary, OldTitle } from "./types";

/** Files looked at together. */
const LOOKS = 8;
/** Files that tell whether a folder is the old one. */
const SAMPLE = 20;

/** What an import does with a title. */
export type PlannedAs =
  /** Added with its files. */
  | "add"
  /** Added without a file, because the old app has none. */
  | "add-empty"
  /** In the library without a file, and gets the one of the old app. */
  | "fill"
  /** In the library, and gets a further version with the files of the old app. */
  | "version"
  /** In the library; nothing changes. */
  | "known"
  /** Left out, for a reason. */
  | "out";

export interface PlannedTitle {
  readonly old: OldTitle;
  readonly as: PlannedAs;
  readonly reason: string | null;
  readonly itemId: number | null;
  readonly files: readonly FoundFile[];
  readonly rootFolderId: number | null;
}

/** An old root folder, for one library. */
export interface OldRoot {
  readonly path: string;
  readonly library: LibraryModule;
  readonly titles: number;
}

/** The root folder of Cevarr that stands for each old one, by its place in the list; null leaves it out. */
export type RootChoices = readonly (number | null)[];

export interface PlanDeps {
  readonly db: Database;
  readonly library: Pick<LibraryRepository, "findRootFolders" | "findItemByProvider">;
  /** The scanners of the active modules, which know where the numbers of a library come from. */
  readonly scanners?: FindScanner;
}

export function rootsOf({ titles }: OldLibrary): readonly OldRoot[] {
  const possible = titles.filter(({ leftOut }) => leftOut === undefined);
  const groups = Map.groupBy(possible, ({ library, root }) => `${library} ${root}`);
  return [...groups.values()]
    .flatMap(([first, ...rest]) =>
      first === undefined ? [] : [{ path: first.root, library: first.library, titles: rest.length + 1 }],
    )
    .toSorted((left, right) => right.titles - left.titles);
}

function isIn(root: OldRoot, title: OldTitle): boolean {
  return title.root === root.path && title.library === root.library;
}

/** The size of a file; null when it is not there. */
async function sizeOf(place: string): Promise<number | null> {
  try {
    const found = await stat(place);
    return found.isFile() ? found.size : null;
  } catch {
    return null;
  }
}

async function countFound(files: readonly OldFile[], oldRoot: string, newRoot: string): Promise<number> {
  const sizes = await Promise.all(
    files.map(async (file) => {
      const place = movedPath(file.path, oldRoot, newRoot);
      const size = place === null ? null : await sizeOf(place);
      return size;
    }),
  );
  return sizes.filter((size) => size !== null).length;
}

/** The folder that has the files of the old one, or else the likeliest by its name. */
async function suggestRoot({ library }: PlanDeps, root: OldRoot, titles: readonly OldTitle[]): Promise<number | null> {
  const folders = library.findRootFolders(root.library);
  const files = titles
    .filter((title) => isIn(root, title))
    .flatMap((title) => title.files)
    .slice(0, SAMPLE);
  const counted = await Promise.all(
    folders.map(async ({ id, path: place }) => ({ id, found: await countFound(files, root.path, place) })),
  );
  const [best] = counted.toSorted((left, right) => right.found - left.found);
  if (best !== undefined && best.found > 0) {
    return best.id;
  }
  const name = path.posix.basename(root.path).toLowerCase();
  const likely =
    folders.find((folder) => folder.path === root.path) ??
    folders.find((folder) => path.basename(folder.path).toLowerCase() === name) ??
    folders[0];
  return likely?.id ?? null;
}

export async function suggestRoots(deps: PlanDeps, old: OldLibrary, roots: readonly OldRoot[]): Promise<RootChoices> {
  const suggested = await Promise.all(
    roots.map(async (root) => {
      const id = await suggestRoot(deps, root, old.titles);
      return id;
    }),
  );
  return suggested;
}

/** Looks each file up below the new root; the text is the path of the first that is not there. */
async function locate(title: OldTitle, newRoot: string): Promise<readonly FoundFile[] | string> {
  const files: FoundFile[] = [];
  for (const { path: place, quality, releaseGroup, episodes, tracks } of title.files) {
    const moved = movedPath(place, title.root, newRoot);
    // eslint-disable-next-line no-await-in-loop -- one after another, to be gentle to a disk others use
    const size = moved === null ? null : await sizeOf(moved);
    if (moved === null || size === null) {
      return moved ?? place;
    }
    files.push({
      path: moved,
      relativePath: path.relative(newRoot, moved),
      size,
      told: { quality, releaseGroup, episodes, tracks },
    });
  }
  return files;
}

/** The title that has one of these files, when it is not this item. */
function ownerOf(db: Database, files: readonly FoundFile[], itemId: number | null): string | null {
  const find = db.query<{ id: number; title: string }, [string]>(
    "SELECT i.id, i.title FROM media_files m JOIN items i ON i.id = m.item_id WHERE m.path = ?",
  );
  const owners = files.map((file) => find.get(file.path));
  return owners.find((owner) => owner !== null && owner.id !== itemId)?.title ?? null;
}

function hasFiles(db: Database, itemId: number): boolean {
  return db.query("SELECT 1 FROM media_files WHERE item_id = ? LIMIT 1").get(itemId) !== null;
}

/** Who numbers the titles of a library. */
function sourceOf({ scanners }: PlanDeps, module: LibraryModule): string {
  return scanners?.(module)?.source.name ?? "TMDB";
}

/** The title in the library; null when it is not there. */
function findKnown(deps: PlanDeps, old: OldTitle, providerId: string): ReturnType<TakeOver["lookUp"]> {
  const takeOver = deps.scanners?.(old.library)?.takeOver;
  if (takeOver !== undefined) {
    const known = takeOver.lookUp(old);
    return known;
  }
  const item = deps.library.findItemByProvider("tmdb", providerId, libraryFor(old.library).itemType);
  return item === null ? null : { itemId: item.id, hasFiles: hasFiles(deps.db, item.id) };
}

/** The files the library does not list yet. */
function unlisted(db: Database, files: readonly FoundFile[]): readonly FoundFile[] {
  const find = db.query("SELECT 1 FROM media_files WHERE path = ?");
  return files.filter((file) => find.get(file.path) === null);
}

/** Whether taking the old title in would add nothing to the version of this name. */
function hasVersion(db: Database, itemId: number, { name, files }: { name: string; files: number }): boolean {
  const version = findVersion(db, itemId, name);
  return (
    version !== null &&
    (files === 0 || db.query("SELECT 1 FROM media_files WHERE version_id = ? LIMIT 1").get(version.id) !== null)
  );
}

interface PlanChoice {
  readonly rootFolderId: number | null;
  /** The version titles that are there already get; null to leave those as they are. */
  readonly version: string | null;
}

/** Why a title cannot come in, before its files are looked at. */
function refusalOf(deps: PlanDeps, { leftOut, providerId, library: module }: OldTitle): string | null {
  if (leftOut !== undefined) {
    return leftOut;
  }
  if (providerId === null) {
    return `It has no ${sourceOf(deps, module)} number.`;
  }
  const elsewhere = itemElsewhere(deps.library, module, providerId);
  return elsewhere === null
    ? null
    : elsewhereReason(elsewhere, libraryFor(module).itemType === "movie" ? "movie" : "series");
}

/** What is there of a title already, and what the old one would become. */
interface Present {
  readonly itemId: number | null;
  readonly as: PlannedAs;
}

function presentOf(deps: PlanDeps, old: OldTitle, version: string | null): Present {
  const files = old.files.length;
  const known = findKnown(deps, old, old.providerId ?? "");
  if (known === null) {
    return { itemId: null, as: files === 0 ? "add-empty" : "add" };
  }
  const { itemId, hasFiles: isFilled } = known;
  if (version !== null && itemId !== null && libraryFor(old.library).keepsVersions) {
    return { itemId, as: hasVersion(deps.db, itemId, { name: version, files }) ? "known" : "version" };
  }
  return { itemId, as: files === 0 || isFilled ? "known" : "fill" };
}

async function planTitle(deps: PlanDeps, old: OldTitle, { rootFolderId, version }: PlanChoice): Promise<PlannedTitle> {
  const { db, library } = deps;
  const nothing = { old, reason: null, itemId: null, files: [], rootFolderId };
  const out = (reason: string): PlannedTitle => ({ ...nothing, as: "out", reason });
  const refusal = refusalOf(deps, old);
  if (refusal !== null) {
    return out(refusal);
  }
  const { itemId, as } = presentOf(deps, old, version);
  if (as === "known") {
    return { ...nothing, as, itemId };
  }
  const folder = library.findRootFolders(old.library).find(({ id }) => id === rootFolderId);
  if (folder === undefined) {
    return out(`Its folder ${old.root} is left out.`);
  }
  const files = await locate(old, folder.path);
  if (typeof files === "string") {
    return out(`Its file is not at ${files}.`);
  }
  const owner = ownerOf(db, files, itemId);
  if (owner !== null) {
    return out(`The file of "${old.title}" belongs to "${owner}" in Cevarr.`);
  }
  if (as !== "version") {
    return { ...nothing, as, itemId, files };
  }
  const added = unlisted(db, files);
  // The same library again has the files of the title itself.
  return { ...nothing, as: files.length > 0 && added.length === 0 ? "known" : as, itemId, files: added };
}

/** What an import would do with every title, in the order of the old app. */
export async function planImport(
  deps: PlanDeps,
  old: OldLibrary,
  { roots: choices, version }: { readonly roots: RootChoices; readonly version: string | null },
): Promise<readonly PlannedTitle[]> {
  const roots = rootsOf(old);
  const planned = new Map<OldTitle, PlannedTitle>();
  await forEachLimited(old.titles, LOOKS, async (title) => {
    const place = roots.findIndex((root) => isIn(root, title));
    planned.set(title, await planTitle(deps, title, { rootFolderId: choices[place] ?? null, version }));
  });
  // The numbers of TheTVDB can split what is one series at TMDB.
  const taken = new Map<string, OldTitle>();
  return old.titles.flatMap((title) => {
    const own = planned.get(title);
    if (own === undefined || own.as === "out" || title.providerId === null) {
      return own ?? [];
    }
    const key = `${libraryFor(title.library).itemType}:${title.providerId}`;
    const first = taken.get(key) ?? title;
    taken.set(key, first);
    return first === title
      ? own
      : Object.assign(own, {
          as: "out",
          reason: `It has the same ${sourceOf(deps, title.library)} number as "${first.title}".`,
          itemId: null,
          files: [],
        });
  });
}
