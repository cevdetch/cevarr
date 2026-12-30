import type { Database } from "bun:sqlite";
import path from "node:path";
import { sanitizeComponent } from "../import/naming";
import type { PublishEvent } from "../modules";
import { storeMoves } from "./move";
import { filesBeside, hasTemporaryFile, isThere, MoveRefusedError, renameAll } from "./move-files";
import type { MovedFile } from "./move-files";
import { COPY, nameAt, versionOfFile } from "./version-names";
import { createVersionsRepository } from "./versions";
import type { ItemVersion } from "./versions";

/**
 * Gives a version the files that carry its name and were in the library before it.
 * What was downloaded for the title's own version stays there, whatever it is called.
 */
export function claimFiles(db: Database, version: Pick<ItemVersion, "id" | "itemId" | "name">): number {
  const own = db
    .query<{ id: number; path: string }, [number]>(
      "SELECT id, path FROM media_files WHERE item_id = ? AND version_id IS NULL AND source_download_id IS NULL",
    )
    .all(version.itemId)
    .filter((file) => versionOfFile(file.path, [version]) !== null);
  const claim = db.query("UPDATE media_files SET version_id = ? WHERE id = ?");
  for (const { id } of own) {
    claim.run(version.id, id);
  }
  return own.length;
}

/** The new place of a file of the version and of what lies beside it, such as subtitles. */
function renamed(video: string, from: string, to: string): readonly MovedFile[] {
  const { dir, name: stem } = path.parse(video);
  const at = nameAt(stem, from);
  if (at === null) {
    // Another app named it, so there is nothing to change.
    return [];
  }
  if (!isThere(video)) {
    throw new MoveRefusedError(`${video} is not on disk. Check that its disk is mounted.`);
  }
  const copy = COPY.exec(stem)?.[0] ?? "";
  const next = `${stem.slice(0, at)}${sanitizeComponent(to)}${copy}`;
  return [video, ...filesBeside(video)]
    .map((file) => ({ from: file, to: path.join(dir, `${next}${path.basename(file).slice(stem.length)}`) }))
    .filter((file) => file.from !== file.to);
}

function assertFree(moves: readonly MovedFile[]): void {
  const taken = moves.find(({ to }) => isThere(to));
  if (taken !== undefined) {
    throw new MoveRefusedError(`${taken.to} is there already.`);
  }
  for (const folder of new Set(moves.map(({ to }) => path.dirname(to)))) {
    if (hasTemporaryFile(folder)) {
      throw new MoveRefusedError(`An import is writing to ${folder} right now. Try again when it is done.`);
    }
  }
}

/**
 * Changes the fields of a version, and the names of its files with its name.
 * Throws a MoveRefusedError when a file cannot get its new name; nothing is changed then.
 */
export function changeVersion(
  { db, publish }: { readonly db: Database; readonly publish?: PublishEvent | undefined },
  version: ItemVersion,
  fields: Omit<ItemVersion, "id" | "itemId">,
): { readonly renamed: number; readonly claimed: number } {
  const videos = db
    .query<{ path: string }, [number]>("SELECT path FROM media_files WHERE version_id = ? ORDER BY path")
    .all(version.id);
  const moves =
    version.name === fields.name ? [] : videos.flatMap((video) => renamed(video.path, version.name, fields.name));
  assertFree(moves);
  let claimed = 0;
  const record = db.transaction(() => {
    storeMoves(db, moves);
    createVersionsRepository(db).update(version.id, fields);
    claimed = version.name === fields.name ? 0 : claimFiles(db, { ...version, name: fields.name });
  });
  const [first] = moves;
  if (first === undefined) {
    record();
  } else {
    // The folders stay, so there is none to take away again.
    renameAll(moves, { root: path.dirname(first.to), record });
    publish?.("media.moved", { itemId: version.itemId, files: moves });
  }
  const listed = new Set(videos.map((video) => video.path));
  return { renamed: moves.filter(({ from }) => listed.has(from)).length, claimed };
}
