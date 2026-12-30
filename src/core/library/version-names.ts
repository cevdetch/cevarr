import type { Database } from "bun:sqlite";
import path from "node:path";
import { sanitizeComponent } from "../import/naming";
import { createVersionsRepository } from "./versions";
import type { ItemVersion } from "./versions";

/** Files say which further version they are of by the end of their name, as imports write it. */

/** The number an import puts behind a name that is taken. */
export const COPY = / \(\d+\)$/u;

/** A version name as files carry it; two names that make the same one are the same. */
export function nameOnDisk(name: string): string {
  return sanitizeComponent(name).normalize("NFC").toLowerCase();
}

/** Where the name of the version starts in this one without its extension; null when it has none. */
export function nameAt(stem: string, name: string): number | null {
  const bare = stem.replace(COPY, "");
  const { length } = sanitizeComponent(name);
  const at = bare.length - length;
  return at > 3 && bare.slice(at - 3, at) === " - " && nameOnDisk(bare.slice(at)) === nameOnDisk(name) ? at : null;
}

/** The version of a title with this name, or one that makes the same file name. */
export function findVersion(db: Database, itemId: number, name: string): ItemVersion | null {
  const versions = createVersionsRepository(db).ofItems([itemId]);
  return versions.find((version) => nameOnDisk(version.name) === nameOnDisk(name)) ?? null;
}

/** The version whose name a file carries; null for the title's own. */
export function versionOfFile<Version extends Pick<ItemVersion, "id" | "name">>(
  file: string,
  versions: readonly Version[],
): Version | null {
  const { name: stem } = path.parse(file);
  return versions.find(({ name }) => nameAt(stem, name) !== null) ?? null;
}
