import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import {
  type AudiobookshelfClient,
  type AudiobookshelfConnection,
  AudiobookshelfError,
  type AudiobookshelfItem,
  type AudiobookshelfLibrary,
  createAudiobookshelfClient,
} from "./client";
import { readConnection } from "./settings";

/** Changes that arrive this close together share one scan. */
const GATHER_MS = 5000;
const FIRST_RETRY_MS = 60 * 1000;
const LAST_RETRY_MS = 60 * 60 * 1000;
/** How long the items of the libraries are kept for finding their pages. */
const ITEMS_KEPT_MS = 60 * 1000;

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
}

/** What the last connection test found. */
export interface AudiobookshelfReport {
  readonly version: string;
  readonly libraries: readonly {
    readonly name: string;
    /** `imported` is whether Cevarr imports to the folder. */
    readonly folders: readonly { readonly path: string; readonly imported: boolean }[];
  }[];
}

export interface AudiobookshelfStatus {
  readonly configured: boolean;
  /** Changes Audiobookshelf has not been told of yet. */
  readonly pending: boolean;
  /** The key may not ask for a scan; Audiobookshelf's own watcher finds the files. */
  readonly watcherOnly: boolean;
  readonly report: AudiobookshelfReport | null;
  readonly lastScan: { readonly at: string; readonly libraries: readonly string[] } | null;
  /** Why the last attempt failed; null once one succeeds. */
  readonly error: string | null;
}

export interface AudiobookshelfService {
  /** Has Audiobookshelf scan the libraries that hold these files, shortly. */
  readonly changed: (paths: readonly string[]) => void;
  /** Checks the saved connection, and sends what is waiting. */
  readonly connect: () => Promise<ActionResult>;
  /** The address of the item at a file or book folder; null when there is none to be found. */
  readonly itemPage: (path: string) => Promise<string | null>;
  readonly status: () => AudiobookshelfStatus;
  readonly stop: () => void;
}

export interface AudiobookshelfServiceOptions {
  readonly settings: SettingsService;
  readonly logger: Logger;
  /** The root folders of Cevarr's libraries. */
  readonly importFolders: () => readonly string[];
  readonly gatherMs?: number;
  readonly firstRetryMs?: number;
}

function withoutSlash(folder: string): string {
  return folder.replace(/\/+$/u, "");
}

function isBelow(folder: string, path: string): boolean {
  return path.startsWith(`${withoutSlash(folder)}/`);
}

/** The libraries that have one of these files in a folder of theirs. */
export function librariesOf(
  libraries: readonly AudiobookshelfLibrary[],
  paths: readonly string[],
): readonly AudiobookshelfLibrary[] {
  return libraries.filter(({ folders }) =>
    folders.some((folder) => paths.some((path) => isBelow(folder, path))),
  );
}

/** The item whose path, named by `key`, is `path` or holds it; the longest one first. */
function holding(
  items: readonly AudiobookshelfItem[],
  path: string,
  key: "path" | "relPath",
): readonly AudiobookshelfItem[] {
  const found = items.filter((item) => item[key] === path || isBelow(item[key], path));
  const longest = Math.max(...found.map((item) => item[key].length));
  return found.filter((item) => item[key].length === longest);
}

/**
 * The item at this path. When Audiobookshelf sees the files under other paths,
 * the path below Cevarr's root folder has to fit exactly one item.
 */
function findItem(
  items: readonly AudiobookshelfItem[],
  path: string,
  importFolders: readonly string[],
): AudiobookshelfItem | null {
  const [same] = holding(items, path, "path");
  if (same !== undefined) {
    return same;
  }
  const root = importFolders.find((folder) => isBelow(folder, path));
  if (root === undefined) {
    return null;
  }
  const relative = holding(items, path.slice(withoutSlash(root).length + 1), "relPath");
  return relative.length === 1 ? (relative[0] ?? null) : null;
}

function connectionId({ baseUrl, apiKey }: AudiobookshelfConnection): string {
  return `${baseUrl}\n${apiKey}`;
}

export function createAudiobookshelfService(
  options: AudiobookshelfServiceOptions,
): AudiobookshelfService {
  const { settings, logger, importFolders } = options;
  const gatherMs = options.gatherMs ?? GATHER_MS;
  const firstRetryMs = options.firstRetryMs ?? FIRST_RETRY_MS;
  const waiting = new Set<string>();
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = firstRetryMs;
  let sending = false;
  let lastScan: AudiobookshelfStatus["lastScan"] = null;
  let lastError: string | null = null;
  // These three belong to one connection, so that they end with its address or key.
  let watcherOnlyFor: string | null = null;
  let tested: { readonly id: string; readonly report: AudiobookshelfReport } | null = null;
  let kept: {
    readonly id: string;
    readonly until: number;
    readonly items: readonly AudiobookshelfItem[];
  } | null = null;

  function clientFor(connection: AudiobookshelfConnection): AudiobookshelfClient {
    return createAudiobookshelfClient(connection, shutdown.signal);
  }

  function isWatcherOnly(connection: AudiobookshelfConnection): boolean {
    return watcherOnlyFor === connectionId(connection);
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(delay: number, run: () => Promise<void>): void {
    if (timer !== null || shutdown.signal.aborted) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      // eslint-disable-next-line typescript/no-floating-promises -- flush() reports failures
      run();
    }, delay);
    timer.unref();
  }

  async function scan(
    connection: AudiobookshelfConnection,
    paths: readonly string[],
  ): Promise<void> {
    const client = clientFor(connection);
    const chosen = librariesOf(await client.libraries(), paths);
    for (const library of chosen) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the first refusal ends the round
      if (!(await client.scan(library.id))) {
        watcherOnlyFor = connectionId(connection);
        return;
      }
    }
    if (chosen.length > 0) {
      lastScan = { at: new Date().toISOString(), libraries: chosen.map(({ name }) => name) };
    }
  }

  /** Sends what is waiting; it stays waiting, for a later try, when that fails. */
  async function flush(): Promise<void> {
    const connection = readConnection(settings);
    if (sending || waiting.size === 0 || connection === null) {
      return;
    }
    const paths = [...waiting];
    waiting.clear();
    sending = true;
    let sent = false;
    try {
      await scan(connection, paths);
      sent = true;
      lastError = null;
    } catch (error) {
      if (shutdown.signal.aborted) {
        return;
      }
      if (error instanceof AudiobookshelfError) {
        lastError = error.message;
        logger.warn("audiobookshelf could not be asked to scan", { reason: error.message });
      } else {
        logger.error("audiobookshelf scan failed", { error });
      }
    } finally {
      sending = false;
    }
    // The database is closed once the service is stopped.
    if (shutdown.signal.aborted) {
      return;
    }
    if (sent) {
      retryMs = firstRetryMs;
      if (waiting.size > 0) {
        schedule(gatherMs, flush);
      }
    } else if (readConnection(settings) !== null) {
      for (const path of paths) {
        waiting.add(path);
      }
      schedule(retryMs, flush);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
    }
  }

  async function test(connection: AudiobookshelfConnection): Promise<AudiobookshelfReport> {
    const client = clientFor(connection);
    const version = await client.version();
    const mayScan = await client.mayScan();
    const libraries = await client.libraries();
    const imported = new Set(importFolders().map((folder) => withoutSlash(folder)));
    watcherOnlyFor = mayScan ? null : connectionId(connection);
    const report = {
      version,
      libraries: libraries.map(({ name, folders }) => ({
        name,
        folders: folders.map((folder) => {
          const path = withoutSlash(folder);
          return { path, imported: imported.has(path) };
        }),
      })),
    };
    tested = { id: connectionId(connection), report };
    return report;
  }

  async function itemsOf(
    connection: AudiobookshelfConnection,
  ): Promise<readonly AudiobookshelfItem[]> {
    const id = connectionId(connection);
    if (kept?.id === id && Date.now() < kept.until) {
      return kept.items;
    }
    const client = clientFor(connection);
    const libraries = await client.libraries();
    const perLibrary = await Promise.all(
      libraries.map(async ({ id: libraryId }) => {
        const found = await client.items(libraryId);
        return found;
      }),
    );
    const items = perLibrary.flat();
    kept = { id, until: Date.now() + ITEMS_KEPT_MS, items };
    return items;
  }

  return {
    changed(paths): void {
      const connection = readConnection(settings);
      if (
        paths.length === 0 ||
        connection === null ||
        isWatcherOnly(connection) ||
        shutdown.signal.aborted
      ) {
        return;
      }
      for (const path of paths) {
        waiting.add(path);
      }
      if (retryMs > firstRetryMs) {
        // News is worth a try before the next retry is due.
        clearTimer();
      }
      schedule(gatherMs, flush);
    },

    async connect(): Promise<ActionResult> {
      const connection = readConnection(settings);
      if (connection === null) {
        waiting.clear();
        clearTimer();
        lastError = null;
        return { ok: true, message: "Saved. Audiobookshelf is not asked until both are set." };
      }
      try {
        const { version, libraries } = await test(connection);
        lastError = null;
        retryMs = firstRetryMs;
        clearTimer();
        if (isWatcherOnly(connection)) {
          waiting.clear();
        } else if (waiting.size > 0) {
          schedule(0, flush);
        }
        const found =
          libraries.length === 0
            ? "It has no book libraries yet."
            : `Book libraries: ${libraries.map(({ name }) => name).join(", ")}.`;
        return { ok: true, message: `Connected to Audiobookshelf ${version}. ${found}` };
      } catch (error) {
        if (!(error instanceof AudiobookshelfError)) {
          throw error;
        }
        lastError = error.message;
        tested = null;
        return { ok: false, message: `Not connected. ${error.message}` };
      }
    },

    async itemPage(path): Promise<string | null> {
      const connection = readConnection(settings);
      if (connection === null) {
        return null;
      }
      try {
        const item = findItem(await itemsOf(connection), path, importFolders());
        return item === null ? null : `${connection.baseUrl}/item/${encodeURIComponent(item.id)}`;
      } catch (error) {
        if (!(error instanceof AudiobookshelfError)) {
          throw error;
        }
        return null;
      }
    },

    status(): AudiobookshelfStatus {
      const connection = readConnection(settings);
      const id = connection === null ? null : connectionId(connection);
      return {
        configured: connection !== null,
        pending: sending || waiting.size > 0,
        watcherOnly: connection !== null && isWatcherOnly(connection),
        report: tested !== null && tested.id === id ? tested.report : null,
        lastScan,
        error: lastError,
      };
    },

    stop(): void {
      shutdown.abort();
      clearTimer();
    },
  };
}
