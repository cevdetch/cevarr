import path from "node:path";
import { COVER_EXTENSIONS, discard, readLimited, store } from "../metadata/cover-art";
import { coverUrl } from "../metadata/open-library";

const REQUEST_TIMEOUT_MS = 20_000;
const MISSING_TTL_MS = 24 * 60 * 60 * 1000;

/** Covers from Open Library, kept on disk: the pages may load images from Cevarr only. */
export interface BookCovers {
  /** The file of a cover, or null while there is none. */
  readonly coverFor: (coverId: number) => Promise<string | null>;
}

export interface BookCoversOptions {
  readonly directory: string;
  readonly userAgent: () => string;
  readonly fetch?: typeof globalThis.fetch;
}

// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- fetch is a function type
export function createBookCovers(options: BookCoversOptions): BookCovers {
  const { directory, userAgent } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const missingUntil = new Map<number, number>();
  const running = new Map<number, Promise<string | null>>();

  async function stored(coverId: number): Promise<string | null> {
    const files = [...COVER_EXTENSIONS.values()].map((extension) =>
      path.join(directory, `${String(coverId)}.${extension}`),
    );
    const found = await Promise.all(
      files.map(async (file): Promise<boolean> => {
        const exists = await Bun.file(file).exists();
        return exists;
      }),
    );
    return files.find((_file, index) => found[index] === true) ?? null;
  }

  /** Null when there is no usable image; only a 404 is remembered. */
  async function download(coverId: number): Promise<string | null> {
    try {
      // Without "default=false" a missing cover is a blank image.
      const response = await fetch(`${coverUrl(coverId)}?default=false`, {
        headers: { "user-agent": userAgent() },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) {
        missingUntil.set(coverId, Date.now() + MISSING_TTL_MS);
      }
      const [type = ""] = (response.headers.get("content-type") ?? "").split(";");
      const extension = COVER_EXTENSIONS.get(type.trim().toLowerCase());
      if (!response.ok || extension === undefined) {
        await discard(response);
        return null;
      }
      const image = await readLimited(response);
      if (image === null) {
        return null;
      }
      const file = path.join(directory, `${String(coverId)}.${extension}`);
      await store(file, image);
      return file;
    } catch {
      // A cover can wait: the next call asks again.
      return null;
    }
  }

  async function find(coverId: number): Promise<string | null> {
    const existing = await stored(coverId);
    if (existing !== null) {
      return existing;
    }
    return (missingUntil.get(coverId) ?? 0) > Date.now() ? null : download(coverId);
  }

  return {
    coverFor: async (coverId): Promise<string | null> => {
      if (!Number.isSafeInteger(coverId) || coverId <= 0) {
        return null;
      }
      // Callers asking for the same cover at once share one download.
      const pending = running.get(coverId) ?? find(coverId);
      running.set(coverId, pending);
      try {
        return await pending;
      } finally {
        running.delete(coverId);
      }
    },
  };
}
