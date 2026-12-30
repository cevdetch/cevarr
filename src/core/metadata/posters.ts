import type { JobDefinition } from "../modules";
import { createPictureStore } from "./pictures";
import type { PictureStoreOptions } from "./pictures";

const BASE_URL = "https://image.tmdb.org/t/p";
/** TMDB allows its data to be kept for six months. */
const KEEP_MS = 180 * 24 * 60 * 60 * 1000;
const POSTER_FILE = /^(?<id>[0-9A-Za-z]+)\.(?:jpg|png)$/u;

/** Widths TMDB serves: beside a line of text, and as a picture. */
export type PosterSize = "w92" | "w342";

/** Posters of films and series from TMDB. */
export interface Posters {
  /** The file of a poster, or null while there is none. */
  readonly posterFor: (size: string, file: string) => Promise<string | null>;
  readonly removeOld: () => Promise<number>;
}

/** The address of a poster in Cevarr, or null when the title has none from TMDB. */
export function posterHref(posterPath: string, size: PosterSize): string | null {
  return POSTER_FILE.test(posterPath.slice(1)) ? `/posters/${size}${posterPath}` : null;
}

export function createPosters(options: PictureStoreOptions): Posters {
  const pictures = createPictureStore(options);
  return {
    posterFor: async (size, file): Promise<string | null> => {
      const id = POSTER_FILE.exec(file)?.groups?.id;
      if (id === undefined || (size !== "w92" && size !== "w342")) {
        return null;
      }
      const poster = await pictures.fileFor(`${size}-${id}`, `${BASE_URL}/${size}/${file}`);
      return poster;
    },
    removeOld: async (): Promise<number> => {
      const removed = await pictures.removeOlderThan(KEEP_MS);
      return removed;
    },
  };
}

export function postersCleanupJob(posters: Posters): JobDefinition {
  return {
    name: "posters.cleanup",
    label: "Posters: remove old copies",
    intervalMs: 24 * 60 * 60 * 1000,
    handler: async (): Promise<Record<string, unknown>> => {
      const removed = await posters.removeOld();
      return { removed };
    },
  };
}
