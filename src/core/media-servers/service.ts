import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { createChangeQueue } from "./change-queue";
import { findItem, librariesOf, withoutSlash } from "./paths";
import { readConnection } from "./settings";
import { MediaServerError } from "./types";
import type {
  MediaServerAdapter,
  MediaServerClient,
  MediaServerConnection,
  MediaServerItem,
  MediaServerLibrary,
} from "./types";

/** How long the items of the libraries are kept for finding their pages. */
const ITEMS_KEPT_MS = 60 * 1000;

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
}

/** What the last connection test found. */
export interface MediaServerReport {
  readonly version: string | null;
  readonly libraries: readonly {
    readonly name: string;
    /** `imported` is whether Cevarr imports to the folder. */
    readonly folders: readonly { readonly path: string; readonly imported: boolean }[];
  }[];
}

export interface MediaServerStatus {
  readonly configured: boolean;
  /** Changes the server has not been told of yet. */
  readonly pending: boolean;
  /** The key may not ask for a scan; the server's own watcher finds the files. */
  readonly watcherOnly: boolean;
  readonly report: MediaServerReport | null;
  readonly lastScan: { readonly at: string; readonly libraries: readonly string[] } | null;
  /** Why the last attempt failed; null once one succeeds. */
  readonly error: string | null;
}

export interface MediaServerService {
  /** Has the server look at the libraries that hold these files, shortly. */
  readonly changed: (paths: readonly string[]) => void;
  /** Has the server look at every library now. */
  readonly scanAll: () => Promise<ActionResult>;
  /** Checks the saved connection, and sends what is waiting. */
  readonly connect: () => Promise<ActionResult>;
  /** The address of the item at a file or folder; null when there is none to be found. */
  readonly itemPage: (path: string) => Promise<string | null>;
  readonly status: () => MediaServerStatus;
  readonly stop: () => void;
}

export interface MediaServerServiceOptions {
  readonly adapter: MediaServerAdapter;
  readonly settings: SettingsService;
  readonly logger: Logger;
  /** The root folders of Cevarr's libraries. */
  readonly importFolders: () => readonly string[];
  readonly gatherMs?: number;
  readonly firstRetryMs?: number;
}

function names(libraries: readonly { readonly name: string }[]): string {
  return libraries.map(({ name }) => name).join(", ");
}

function connectionId({ baseUrl, apiKey }: MediaServerConnection): string {
  return `${baseUrl}\n${apiKey}`;
}

export function createMediaServerService(options: MediaServerServiceOptions): MediaServerService {
  const { adapter, settings, logger, importFolders } = options;
  const { name } = adapter;
  const shutdown = new AbortController();
  let lastScan: MediaServerStatus["lastScan"] = null;
  let lastError: string | null = null;
  // These three belong to one connection, so that they end with its address or key.
  let watcherOnlyFor: string | null = null;
  let tested: { readonly id: string; readonly report: MediaServerReport } | null = null;
  let kept: {
    readonly id: string;
    readonly until: number;
    readonly items: readonly MediaServerItem[];
  } | null = null;

  const connection = (): MediaServerConnection | null => readConnection(settings, adapter.id);

  function clientFor(target: MediaServerConnection): MediaServerClient {
    return adapter.connect(target, shutdown.signal);
  }

  function isWatcherOnly(target: MediaServerConnection): boolean {
    return watcherOnlyFor === connectionId(target);
  }

  /** Has the libraries `choose` picks scanned, and resolves to them. */
  async function scan(
    target: MediaServerConnection,
    choose: (libraries: readonly MediaServerLibrary[]) => readonly MediaServerLibrary[],
  ): Promise<readonly MediaServerLibrary[]> {
    const client = clientFor(target);
    const libraries = await client.libraries();
    if (libraries.length === 0 && adapter.unknownFiles === "all") {
      throw new MediaServerError(`${name} has no libraries yet.`);
    }
    const chosen = choose(libraries);
    for (const library of chosen) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the first refusal ends the round
      if (!(await client.scan(library.id))) {
        watcherOnlyFor = connectionId(target);
        lastError = null;
        return [];
      }
    }
    if (chosen.length > 0) {
      lastScan = { at: new Date().toISOString(), libraries: chosen.map((library) => library.name) };
    }
    lastError = null;
    return chosen;
  }

  async function send(paths: readonly string[]): Promise<boolean> {
    const target = connection();
    if (target === null) {
      return true;
    }
    try {
      await scan(target, (libraries) => librariesOf(libraries, paths, adapter.unknownFiles));
      return true;
    } catch (error) {
      // The database is closed once the service is stopped.
      if (shutdown.signal.aborted) {
        return true;
      }
      if (error instanceof MediaServerError) {
        lastError = error.message;
        logger.warn("media server could not be asked to scan", {
          server: adapter.id,
          reason: error.message,
        });
      } else {
        logger.error("media server scan failed", { server: adapter.id, error });
      }
      return connection() === null;
    }
  }

  const queue = createChangeQueue({
    send,
    gatherMs: options.gatherMs,
    firstRetryMs: options.firstRetryMs,
  });

  async function test(target: MediaServerConnection): Promise<MediaServerReport> {
    const client = clientFor(target);
    const version = (await client.version?.()) ?? null;
    const mayScan = (await client.mayScan?.()) ?? true;
    const libraries = await client.libraries();
    const imported = new Set(importFolders().map((folder) => withoutSlash(folder)));
    watcherOnlyFor = mayScan ? null : connectionId(target);
    const report = {
      version,
      libraries: libraries.map((library) => ({
        name: library.name,
        folders: library.folders.map((folder) => {
          const path = withoutSlash(folder);
          return { path, imported: imported.has(path) };
        }),
      })),
    };
    tested = { id: connectionId(target), report };
    return report;
  }

  async function itemsOf(
    target: MediaServerConnection,
    items: () => Promise<readonly MediaServerItem[]>,
  ): Promise<readonly MediaServerItem[]> {
    const id = connectionId(target);
    if (kept?.id === id && Date.now() < kept.until) {
      return kept.items;
    }
    const found = await items();
    kept = { id, until: Date.now() + ITEMS_KEPT_MS, items: found };
    return found;
  }

  return {
    changed(paths): void {
      const target = connection();
      if (target !== null && !isWatcherOnly(target)) {
        queue.add(paths);
      }
    },

    async scanAll(): Promise<ActionResult> {
      const target = connection();
      if (target === null) {
        return { ok: false, message: `Enter ${name}'s address and an API key first.` };
      }
      try {
        const scanned = await scan(target, (libraries) => libraries);
        return isWatcherOnly(target)
          ? { ok: false, message: `This key may not ask ${name} for a scan.` }
          : { ok: true, message: `${name} is refreshing ${names(scanned)}.` };
      } catch (error) {
        if (!(error instanceof MediaServerError)) {
          throw error;
        }
        lastError = error.message;
        return { ok: false, message: error.message };
      }
    },

    async connect(): Promise<ActionResult> {
      const target = connection();
      if (target === null) {
        queue.clear();
        lastError = null;
        return { ok: true, message: adapter.messages.incomplete };
      }
      try {
        const { version, libraries } = await test(target);
        lastError = null;
        if (isWatcherOnly(target)) {
          queue.clear();
        } else {
          queue.sendNow();
        }
        const found = libraries.map((library) => library.name);
        return { ok: true, message: adapter.messages.connected(version, found) };
      } catch (error) {
        if (!(error instanceof MediaServerError)) {
          throw error;
        }
        lastError = error.message;
        tested = null;
        return { ok: false, message: adapter.messages.notConnected(error.message) };
      }
    },

    async itemPage(path): Promise<string | null> {
      const target = connection();
      const pages = target === null ? undefined : clientFor(target).itemPages;
      if (target === null || pages === undefined) {
        return null;
      }
      try {
        const item = findItem(await itemsOf(target, pages.items), path, importFolders());
        return item === null ? null : pages.address(item.id);
      } catch (error) {
        if (!(error instanceof MediaServerError)) {
          throw error;
        }
        return null;
      }
    },

    status(): MediaServerStatus {
      const target = connection();
      const id = target === null ? null : connectionId(target);
      return {
        configured: target !== null,
        pending: queue.pending(),
        watcherOnly: target !== null && isWatcherOnly(target),
        report: tested?.id === id ? tested.report : null,
        lastScan,
        error: lastError,
      };
    },

    stop(): void {
      shutdown.abort();
      queue.stop();
    },
  };
}
