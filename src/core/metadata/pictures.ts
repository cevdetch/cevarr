import { readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MISSING_TTL_MS = 24 * 60 * 60 * 1000;
const EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

/** Pictures from elsewhere, kept on disk: the pages may load images from Cevarr only. */
export interface PictureStore {
  /**
   * The file of a picture, downloaded the first time, or null while there is none.
   * The name becomes a file name, so the caller checks it.
   */
  readonly fileFor: (name: string, url: string) => Promise<string | null>;
  /** Deletes the pictures stored longer ago than that, and returns how many. */
  readonly removeOlderThan: (ageMs: number) => Promise<number>;
}

export interface PictureStoreOptions {
  readonly directory: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly headers?: () => Record<string, string>;
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone.
  }
}

/** The body, or null when it is larger than a picture may be. */
async function readLimited(response: Response): Promise<Blob | null> {
  if (Number(response.headers.get("content-length") ?? "0") > MAX_BYTES) {
    await discard(response);
    return null;
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  // Leaving the loop early cancels the rest of the body.
  const body: ReadableStream<Uint8Array> | null = response.body;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) {
      return null;
    }
    chunks.push(new Uint8Array(chunk));
  }
  return size === 0 ? null : new Blob(chunks);
}

async function store(file: string, image: Blob): Promise<void> {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, image);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function removeOld(directory: string, before: number): Promise<number> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    // Nothing was stored yet.
    return 0;
  }
  const removed = await Promise.all(
    names.map(async (name): Promise<boolean> => {
      const file = path.join(directory, name);
      const { mtimeMs } = await stat(file);
      if (mtimeMs >= before) {
        return false;
      }
      await rm(file, { force: true });
      return true;
    }),
  );
  return removed.filter(Boolean).length;
}

export function createPictureStore(options: PictureStoreOptions): PictureStore {
  const { directory, headers } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const missingUntil = new Map<string, number>();
  const running = new Map<string, Promise<string | null>>();

  async function stored(name: string): Promise<string | null> {
    const files = [...EXTENSIONS.values()].map((extension) => path.join(directory, `${name}.${extension}`));
    const found = await Promise.all(
      files.map(async (file): Promise<boolean> => {
        const exists = await Bun.file(file).exists();
        return exists;
      }),
    );
    return files.find((_file, index) => found[index] === true) ?? null;
  }

  /** Null when there is no usable image; only a 404 is remembered. */
  async function download(name: string, url: string): Promise<string | null> {
    let extension: string | undefined;
    let image: Blob | null;
    try {
      const response = await fetch(url, {
        headers: headers?.() ?? {},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) {
        missingUntil.set(name, now() + MISSING_TTL_MS);
      }
      const [type = ""] = (response.headers.get("content-type") ?? "").split(";");
      extension = EXTENSIONS.get(type.trim().toLowerCase());
      if (!response.ok || extension === undefined) {
        await discard(response);
        return null;
      }
      image = await readLimited(response);
    } catch {
      // A picture can wait: the next call asks again.
      return null;
    }
    if (image === null) {
      return null;
    }
    const file = path.join(directory, `${name}.${extension}`);
    await store(file, image);
    return file;
  }

  async function find(name: string, url: string): Promise<string | null> {
    const existing = await stored(name);
    if (existing !== null) {
      return existing;
    }
    return (missingUntil.get(name) ?? 0) > now() ? null : download(name, url);
  }

  return {
    fileFor: async (name, url): Promise<string | null> => {
      // Callers asking for the same picture at once share one download.
      const pending = running.get(name) ?? find(name, url);
      running.set(name, pending);
      try {
        return await pending;
      } finally {
        running.delete(name);
      }
    },
    removeOlderThan: async (ageMs): Promise<number> => {
      const removed = await removeOld(directory, now() - ageMs);
      return removed;
    },
  };
}
