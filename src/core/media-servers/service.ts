import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { createChangeQueue } from "./change-queue";
import { changedFolders, findItem, librariesOf, withoutSlash } from "./paths";
import { isSwitchedOff, mediaServerKeys, savedConnection } from "./settings";
import { MediaServerError } from "./types";
import type {
  MediaServerAdapter,
  MediaServerClient,
  MediaServerConnection,
  MediaServerItem,
  MediaServerLibrary,
  WatchedAccount,
  WatchedMediaItem,
} from "./types";

/** How long the items of the libraries are kept for finding their pages. */
const ITEMS_KEPT_MS = 60 * 1000;
const WATCHED_ACCOUNT_CONCURRENCY = 4;

export interface WatchedSnapshot {
  /** Selected account IDs that still exist and are enabled on the server. */
  readonly activeAccountIds: readonly string[];
  readonly byAccount: ReadonlyMap<string, readonly WatchedMediaItem[]>;
}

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
  /** Whether an address and a key are saved. */
  readonly configured: boolean;
  /** Configured and not switched off; only then Cevarr sends it anything. */
  readonly on: boolean;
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
  /** Whether `changed` does anything. */
  readonly listens: () => boolean;
  /** Has the server look at every library now. */
  readonly scanAll: () => Promise<ActionResult>;
  /** Checks the saved connection, and sends what is waiting. */
  readonly connect: () => Promise<ActionResult>;
  /** The address of the item at a file or folder; null when there is none to be found. */
  readonly itemPage: (path: string) => Promise<string | null>;
  /** Non-disabled accounts on this server, when it supports watched suggestions. */
  readonly watchedAccounts: () => Promise<readonly WatchedAccount[]>;
  /** Live watched items for the selected accounts; rejects with MediaServerError on failure. */
  readonly watchedSnapshot: (accountIds: readonly string[]) => Promise<WatchedSnapshot>;
  /** Switching off drops what is waiting or running, and keeps the connection. */
  readonly switchOn: (on: boolean) => Promise<ActionResult>;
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
  let stopped = false;
  let requests = new AbortController();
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

  /** Null while the server is off or not set up. */
  function connection(): MediaServerConnection | null {
    return isSwitchedOff(settings, adapter.id) ? null : savedConnection(settings, adapter.id);
  }

  function clientFor(target: MediaServerConnection): MediaServerClient {
    return adapter.connect(target, requests.signal);
  }

  function isWatcherOnly(target: MediaServerConnection): boolean {
    return watcherOnlyFor === connectionId(target);
  }

  /** Has the libraries with these files scanned, or all of them, and resolves to them. */
  async function scan(
    target: MediaServerConnection,
    paths: readonly string[] | "all",
  ): Promise<readonly MediaServerLibrary[]> {
    const client = clientFor(target);
    const libraries = await client.libraries();
    if (libraries.length === 0 && adapter.unknownFiles === "all") {
      throw new MediaServerError(`${name} has no ${adapter.libraryWord} yet.`);
    }
    const chosen = paths === "all" ? libraries : librariesOf(libraries, paths, adapter.unknownFiles);
    for (const library of chosen) {
      const folders = paths === "all" ? [] : changedFolders(library, libraries, paths);
      // eslint-disable-next-line eslint/no-await-in-loop -- the first refusal ends the round
      if (!(await client.scan(library.id, folders))) {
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
      await scan(target, paths);
      return true;
    } catch (error) {
      // The database is closed once the service is stopped.
      if (stopped || connection() === null) {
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
      return false;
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

  async function connect(): Promise<ActionResult> {
    const target = connection();
    if (target === null) {
      queue.clear();
      lastError = null;
      return {
        ok: true,
        message: `Saved. ${name} stays off until its address and ${adapter.keyName} are set.`,
      };
    }
    try {
      const { version, libraries } = await test(target);
      lastError = null;
      if (isWatcherOnly(target)) {
        queue.clear();
      } else {
        queue.sendNow();
      }
      const server = version === null ? name : `${name} ${version}`;
      const found =
        libraries.length === 0 ? `It has no ${adapter.libraryWord} yet.` : `Libraries: ${names(libraries)}.`;
      return { ok: true, message: `Connected to ${server}. ${found}` };
    } catch (error) {
      if (!(error instanceof MediaServerError)) {
        throw error;
      }
      lastError = error.message;
      tested = null;
      return { ok: false, message: `Not connected. ${error.message}` };
    }
  }

  return {
    changed(paths): void {
      const target = connection();
      if (target !== null && !isWatcherOnly(target)) {
        queue.add(paths);
      }
    },

    listens(): boolean {
      const target = connection();
      return target !== null && !isWatcherOnly(target);
    },

    async scanAll(): Promise<ActionResult> {
      const target = connection();
      if (target === null) {
        return { ok: false, message: `${name} is off or not set up.` };
      }
      try {
        const scanned = await scan(target, "all");
        if (isWatcherOnly(target)) {
          return { ok: false, message: `This key may not ask ${name} for a scan.` };
        }
        return scanned.length === 0
          ? { ok: false, message: `${name} has no ${adapter.libraryWord} yet.` }
          : { ok: true, message: `${name} is scanning ${names(scanned)}.` };
      } catch (error) {
        if (!(error instanceof MediaServerError)) {
          throw error;
        }
        lastError = error.message;
        return { ok: false, message: error.message };
      }
    },

    connect,

    async switchOn(on): Promise<ActionResult> {
      settings.set(mediaServerKeys(adapter.id).enabled, String(on));
      if (on) {
        const result = await connect();
        return result;
      }
      requests.abort();
      requests = new AbortController();
      queue.clear();
      lastError = null;
      return { ok: true, message: `${name} is off. Its address and key stay saved.` };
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

    async watchedAccounts(): Promise<readonly WatchedAccount[]> {
      const target = connection();
      if (target === null) {
        throw new MediaServerError(`${name} is off or not set up.`);
      }
      const { watched } = clientFor(target);
      if (watched === undefined) {
        throw new MediaServerError(`${name} does not support watched suggestions.`);
      }
      const accounts = await watched.accounts();
      return accounts;
    },

    async watchedSnapshot(accountIds): Promise<WatchedSnapshot> {
      const target = connection();
      if (target === null) {
        throw new MediaServerError(`${name} is off or not set up.`);
      }
      const { watched } = clientFor(target);
      if (watched === undefined) {
        throw new MediaServerError(`${name} does not support watched suggestions.`);
      }
      const accounts = await watched.accounts();
      const validIds = new Set(accounts.map(({ id }) => id));
      const activeAccountIds = accountIds.filter((id) => validIds.has(id));
      const byAccount = new Map<string, readonly WatchedMediaItem[]>();
      for (let index = 0; index < activeAccountIds.length; index += WATCHED_ACCOUNT_CONCURRENCY) {
        const batch = activeAccountIds.slice(index, index + WATCHED_ACCOUNT_CONCURRENCY);
        // eslint-disable-next-line eslint/no-await-in-loop -- bounded concurrency per media server
        const loaded = await Promise.all(
          batch.map(async (accountId) => [accountId, await watched.itemsForAccount(accountId)] as const),
        );
        for (const [accountId, items] of loaded) {
          byAccount.set(accountId, items);
        }
      }
      return { activeAccountIds, byAccount };
    },

    status(): MediaServerStatus {
      const target = connection();
      const id = target === null ? null : connectionId(target);
      return {
        configured: savedConnection(settings, adapter.id) !== null,
        on: target !== null,
        pending: queue.pending(),
        watcherOnly: target !== null && isWatcherOnly(target),
        report: tested?.id === id ? tested.report : null,
        lastScan,
        error: target === null ? null : lastError,
      };
    },

    stop(): void {
      stopped = true;
      requests.abort();
      queue.stop();
    },
  };
}
