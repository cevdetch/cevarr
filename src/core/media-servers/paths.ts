import type { MediaServerAdapter, MediaServerItem, MediaServerLibrary } from "./types";

export function withoutSlash(folder: string): string {
  return folder.replace(/\/+$/u, "");
}

export function isBelow(folder: string, path: string): boolean {
  return path.startsWith(`${withoutSlash(folder)}/`);
}

function holds({ folders }: MediaServerLibrary, path: string): boolean {
  return folders.some((folder) => isBelow(folder, path));
}

/** The libraries to scan for these files. */
export function librariesOf(
  libraries: readonly MediaServerLibrary[],
  paths: readonly string[],
  unknownFiles: MediaServerAdapter["unknownFiles"],
): readonly MediaServerLibrary[] {
  const allKnown = paths.every((path) => libraries.some((library) => holds(library, path)));
  return allKnown || unknownFiles === "none"
    ? libraries.filter((library) => paths.some((path) => holds(library, path)))
    : libraries;
}

/** More folders than this and one scan of the whole library is less work. */
const MAX_FOLDERS = 20;

/** The folders in the library with changed files; none when only a full scan finds them all. */
export function changedFolders(
  library: MediaServerLibrary,
  libraries: readonly MediaServerLibrary[],
  paths: readonly string[],
): readonly string[] {
  if (!paths.every((path) => libraries.some((other) => holds(other, path)))) {
    return [];
  }
  const inside = paths.filter((path) => holds(library, path));
  const folders = new Set(inside.map((path) => path.slice(0, path.lastIndexOf("/"))));
  return folders.size > MAX_FOLDERS ? [] : [...folders];
}

/** The item whose path, named by `key`, is `path` or holds it; the longest one first. */
function holding(
  items: readonly MediaServerItem[],
  path: string,
  key: "path" | "relPath",
): readonly MediaServerItem[] {
  const found = items.filter((item) => item[key] === path || isBelow(item[key], path));
  const longest = Math.max(...found.map((item) => item[key].length));
  return found.filter((item) => item[key].length === longest);
}

/**
 * The item at this path. When the server sees the files under other paths, the
 * path below Cevarr's root folder has to fit exactly one item.
 */
export function findItem(
  items: readonly MediaServerItem[],
  path: string,
  importFolders: readonly string[],
): MediaServerItem | null {
  const [same] = holding(items, path, "path");
  if (same !== undefined) {
    return same;
  }
  const root = importFolders.find((folder) => isBelow(folder, path));
  if (root === undefined) {
    return null;
  }
  const relative = holding(items, path.slice(withoutSlash(root).length + 1), "relPath");
  return relative.length === 1 ? (relative[0] ?? null) : null;
}
