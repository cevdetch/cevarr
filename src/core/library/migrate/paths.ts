import path from "node:path";

/** A path of the old app, which can run on Windows, with "/" and nothing behind it. */
export function oldPath(value: string): string {
  const isWindows = /^(?:[a-z]:|\\\\)/iu.test(value);
  const slashed = isWindows ? value.replaceAll("\\", "/") : value;
  return slashed.length > 1 ? slashed.replace(/\/+$/u, "") : slashed;
}

/** Where a file below the old root is below the new one; null when it is not below the old root. */
export function movedPath(file: string, oldRoot: string, newRoot: string): string | null {
  const start = oldRoot.endsWith("/") ? oldRoot : `${oldRoot}/`;
  const inside = file.startsWith(start) ? file.slice(start.length) : "";
  if (inside === "" || inside.split("/").includes("..")) {
    return null;
  }
  return path.join(newRoot, inside);
}
