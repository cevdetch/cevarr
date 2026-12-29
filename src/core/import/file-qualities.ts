import type { Database } from "bun:sqlite";
import { isLibraryModule, libraryFor } from "../libraries";
import { qualityName } from "../releases/known-qualities";
import { parseRelease } from "../releases/parser";
import { videoFileQuality } from "../releases/video-file";

/**
 * Gives the video files stored without a quality the one of the release they
 * came from. The files keep their names. Returns how many were filled in.
 */
export function fillFileQualities(db: Database): number {
  const files = db
    .query<{ id: number; module: string; name: string; releaseTitle: string }, []>(
      `SELECT mf.id, i.module, mf.relative_path AS name, d.release_title AS releaseTitle
       FROM media_files mf JOIN items i ON i.id = mf.item_id
       JOIN downloads d ON d.id = mf.source_download_id
       WHERE mf.quality IS NULL`,
    )
    .all();
  const store = db.prepare<unknown, [string, number]>(
    "UPDATE media_files SET quality = ? WHERE id = ?",
  );
  return db.transaction((): number => {
    let filled = 0;
    for (const { id, module, name, releaseTitle } of files) {
      if (!isLibraryModule(module) || libraryFor(module).media !== "video") {
        continue;
      }
      // The name can hold the title of an episode, such as "The Web", so only its resolution counts.
      const named = { ...parseRelease(name.slice(name.lastIndexOf("/") + 1)), source: null };
      const quality = videoFileQuality(named, releaseTitle);
      if (quality !== null) {
        store.run(qualityName(quality), id);
        filled += 1;
      }
    }
    return filled;
  })();
}
