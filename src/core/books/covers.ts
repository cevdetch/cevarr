import { coverUrl } from "../metadata/open-library";
import { createPictureStore } from "../metadata/pictures";

/** Covers from Open Library. */
export interface BookCovers {
  /** The file of a cover, or null while there is none. */
  readonly coverFor: (coverId: number) => Promise<string | null>;
}

export interface BookCoversOptions {
  readonly directory: string;
  readonly userAgent: () => string;
  readonly fetch?: typeof globalThis.fetch;
}

export function createBookCovers({ userAgent, ...options }: BookCoversOptions): BookCovers {
  const pictures = createPictureStore({ ...options, headers: () => ({ "user-agent": userAgent() }) });
  return {
    coverFor: async (coverId): Promise<string | null> => {
      if (!Number.isSafeInteger(coverId) || coverId <= 0) {
        return null;
      }
      // Without "default=false" a missing cover is a blank image.
      const file = await pictures.fileFor(String(coverId), `${coverUrl(coverId)}?default=false`);
      return file;
    },
  };
}
