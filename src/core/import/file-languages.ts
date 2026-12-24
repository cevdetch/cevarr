import type { Database } from "bun:sqlite";
import { readAudioLanguages, withFileReader } from "../matroska";
import { UNKNOWN_TRACK } from "../releases/audio-standing";

const MATROSKA = /\.(?:mkv|webm)$/iu;

/** Languages of the audio tracks as they are stored; null when the file cannot be opened. */
export async function languagesOf(path: string): Promise<string | null> {
  if (!MATROSKA.test(path)) {
    return "";
  }
  try {
    const languages = await withFileReader(path, readAudioLanguages);
    return (languages ?? []).map((language) => language ?? UNKNOWN_TRACK).join(",");
  } catch {
    // The disk may be away for now, so it is tried again.
    return null;
  }
}

/** Notes the audio languages of an item's files that were not read yet. */
export async function readFileLanguages(db: Database, itemId: number): Promise<void> {
  const files = db
    .query<{ id: number; path: string }, [number]>(
      "SELECT id, path FROM media_files WHERE item_id = ? AND language IS NULL",
    )
    .all(itemId);
  const read = await Promise.all(
    files.map(async ({ id, path }) => {
      const language = await languagesOf(path);
      return { id, language };
    }),
  );
  for (const { id, language } of read) {
    db.query("UPDATE media_files SET language = ? WHERE id = ?").run(language, id);
  }
}
