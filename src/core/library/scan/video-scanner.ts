import type { Database } from "bun:sqlite";
import { libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import { tmdbSearchFailure } from "../../metadata/tmdb-failure";
import type { MetadataProvider } from "../../metadata/types";
import { addTitle } from "./add";
import type { AddTitleDeps } from "./add";
import { VIDEOS } from "./files";
import { matchTitle } from "./match";
import type { TitleMatch } from "./match";
import type { LibraryScanner } from "./scanner";
import { groupTitles } from "./titles";
import type { FoundTitle } from "./titles";

export interface VideoScannerDeps extends AddTitleDeps {
  readonly metadata: MetadataProvider;
}

/** The files of series that have their episodes. The others can get them from another scan. */
function placedFiles(db: Database): ReadonlySet<string> {
  return new Set(
    db
      .query<{ path: string }, []>(
        `SELECT path FROM media_files
         WHERE episodes_by_hand = 1 OR EXISTS (SELECT 1 FROM episode_files WHERE media_file_id = media_files.id)`,
      )
      .all()
      .map(({ path }) => path),
  );
}

/** Reads movies and series by the names of their files; null for a library of something else. */
export function videoScanner(deps: VideoScannerDeps, module: LibraryModule): LibraryScanner | null {
  const { itemType: type } = libraryFor(module);
  if (type !== "movie" && type !== "series") {
    return null;
  }
  const { db, library, metadata } = deps;

  async function match(found: FoundTitle): Promise<TitleMatch | null> {
    const hit = await matchTitle(metadata, type === "movie" ? "movie" : "series", found);
    const item = hit === null ? null : library.findItemByProvider("tmdb", hit.providerId, type);
    // What another library has cannot be added, so it is one to look at.
    return hit === null ? null : { ...hit, sure: hit.sure && (item === null || item.module === module) };
  }

  return {
    source: {
      name: "TMDB",
      files: "videos",
      failure: tmdbSearchFailure,
      link: (providerId) =>
        `https://www.themoviedb.org/${type === "movie" ? "movie" : "tv"}/${encodeURIComponent(providerId)}`,
    },
    kinds: VIDEOS,
    group: (files) => groupTitles(files, type),
    ...(type === "series" ? { known: (): ReadonlySet<string> => placedFiles(db) } : {}),
    open: async (found) => {
      await Promise.resolve();
      return [
        {
          title: found.title,
          files: found.files,
          match: async (): Promise<TitleMatch | null> => {
            const matched = await match(found);
            return matched;
          },
        },
      ];
    },
    add: async (title): Promise<number> => {
      const itemId = await addTitle(deps, { ...title, module, type });
      return itemId;
    },
  };
}
