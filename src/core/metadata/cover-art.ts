import { rename, rm } from "node:fs/promises";
import path from "node:path";

const BASE_URL = "https://coverartarchive.org";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MISSING_TTL_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const COVER_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export interface CoverIds {
  readonly editionId: string | null;
  readonly releaseGroupId: string;
}

export interface CoverArt {
  readonly coverFor: (ids: CoverIds) => Promise<string | null>;
}

export interface CoverArtOptions {
  readonly directory: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

type Kind = "release" | "release-group";

// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- a body is read once
export async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone.
  }
}

/** The body, or null when it is larger than a cover may be. */
// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- a body is read once
export async function readLimited(response: Response): Promise<Blob | null> {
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

export async function store(file: string, image: Blob): Promise<void> {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, image);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function createCoverArt(options: CoverArtOptions): CoverArt {
  const { directory } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const missingUntil = new Map<string, number>();
  const running = new Map<string, Promise<string | null>>();

  async function stored(name: string): Promise<string | null> {
    const files = [...COVER_EXTENSIONS.values()].map((extension) =>
      path.join(directory, `${name}.${extension}`),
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
  async function download(kind: Kind, id: string): Promise<string | null> {
    const name = `${kind}-${id}`;
    let extension: string | undefined;
    let image: Blob | null;
    try {
      const response = await fetch(`${BASE_URL}/${kind}/${id}/front-500`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) {
        missingUntil.set(name, now() + MISSING_TTL_MS);
      }
      const [type = ""] = (response.headers.get("content-type") ?? "").split(";");
      extension = COVER_EXTENSIONS.get(type.trim().toLowerCase());
      if (!response.ok || extension === undefined) {
        await discard(response);
        return null;
      }
      image = await readLimited(response);
    } catch {
      // A cover can wait: the next call asks again.
      return null;
    }
    if (image === null) {
      return null;
    }
    const file = path.join(directory, `${name}.${extension}`);
    await store(file, image);
    return file;
  }

  async function find(kind: Kind, id: string): Promise<string | null> {
    const name = `${kind}-${id}`;
    const existing = await stored(name);
    if (existing !== null) {
      return existing;
    }
    if ((missingUntil.get(name) ?? 0) > now()) {
      return null;
    }
    return download(kind, id);
  }

  /** Callers asking for the same cover at once share one download. */
  async function shared(kind: Kind, id: string): Promise<string | null> {
    if (!UUID.test(id)) {
      return null;
    }
    const key = `${kind}-${id}`;
    let pending = running.get(key);
    if (pending === undefined) {
      pending = find(kind, id);
      running.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      running.delete(key);
    }
  }

  return {
    coverFor: async ({ editionId, releaseGroupId }: CoverIds): Promise<string | null> => {
      const edition = editionId === null ? null : await shared("release", editionId);
      return edition ?? shared("release-group", releaseGroupId);
    },
  };
}
