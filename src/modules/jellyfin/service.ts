import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import { createJellyfinClient, JellyfinError } from "./client";
import type { JellyfinLibrary } from "./client";
import { readConnection } from "./settings";

/** Changes that arrive this close together share one refresh. */
const GATHER_MS = 5000;
const FIRST_RETRY_MS = 60 * 1000;
const LAST_RETRY_MS = 60 * 60 * 1000;

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface JellyfinStatus {
  readonly configured: boolean;
  /** Changes Jellyfin has not been told of yet. */
  readonly pending: boolean;
  readonly lastRefresh: { readonly at: string; readonly libraries: readonly string[] } | null;
  /** Why the last attempt failed; null once one succeeds. */
  readonly error: string | null;
}

export interface JellyfinService {
  /** Has Jellyfin look at the libraries that hold these files, shortly. */
  readonly changed: (paths: readonly string[]) => void;
  /** Has Jellyfin look at every library now. */
  readonly refreshAll: () => Promise<ActionResult>;
  /** Checks the saved connection, and sends what is waiting. */
  readonly connect: () => Promise<ActionResult>;
  readonly status: () => JellyfinStatus;
  readonly stop: () => void;
}

export interface JellyfinServiceOptions {
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly gatherMs?: number;
  readonly firstRetryMs?: number;
}

function holds({ locations }: JellyfinLibrary, path: string): boolean {
  return locations.some((location) => path.startsWith(`${location.replace(/\/+$/u, "")}/`));
}

/**
 * The libraries the files belong to. All of them when a file is in none, as
 * Jellyfin then sees the files under other paths than Cevarr.
 */
export function librariesOf(
  libraries: readonly JellyfinLibrary[],
  paths: readonly string[],
): readonly JellyfinLibrary[] {
  return paths.every((path) => libraries.some((library) => holds(library, path)))
    ? libraries.filter((library) => paths.some((path) => holds(library, path)))
    : libraries;
}

function names(libraries: readonly JellyfinLibrary[]): string {
  return libraries.map((library) => library.name).join(", ");
}

export function createJellyfinService(options: JellyfinServiceOptions): JellyfinService {
  const { settings, logger } = options;
  const gatherMs = options.gatherMs ?? GATHER_MS;
  const firstRetryMs = options.firstRetryMs ?? FIRST_RETRY_MS;
  const waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = firstRetryMs;
  let sending = false;
  let stopped = false;
  let lastRefresh: JellyfinStatus["lastRefresh"] = null;
  let lastError: string | null = null;

  /** Refreshes the libraries `choose` picks, and remembers how it went. */
  async function refresh(
    choose: (libraries: readonly JellyfinLibrary[]) => readonly JellyfinLibrary[],
  ): Promise<ActionResult> {
    const connection = readConnection(settings);
    if (connection === null) {
      return { ok: false, message: "Enter Jellyfin's address and an API key first." };
    }
    try {
      const client = createJellyfinClient(connection);
      const libraries = await client.libraries();
      if (libraries.length === 0) {
        throw new JellyfinError("Jellyfin has no libraries yet.");
      }
      const chosen = choose(libraries);
      for (const library of chosen) {
        // eslint-disable-next-line eslint/no-await-in-loop -- Jellyfin works through them in turn anyway
        await client.refresh(library.id);
      }
      lastRefresh = { at: new Date().toISOString(), libraries: chosen.map(({ name }) => name) };
      lastError = null;
      return { ok: true, message: `Jellyfin is refreshing ${names(chosen)}.` };
    } catch (error) {
      if (!(error instanceof JellyfinError)) {
        throw error;
      }
      lastError = error.message;
      return { ok: false, message: error.message };
    }
  }

  function schedule(delay: number, run: () => Promise<void>): void {
    if (timer !== null || stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      // eslint-disable-next-line typescript/no-floating-promises -- flush() reports failures
      run();
    }, delay);
    timer.unref();
  }

  /** Sends what is waiting; it stays waiting, for a later try, when that fails. */
  async function flush(): Promise<void> {
    if (sending || waiting.size === 0) {
      return;
    }
    const paths = [...waiting];
    waiting.clear();
    sending = true;
    let sent = false;
    try {
      const result = await refresh((libraries) => librariesOf(libraries, paths));
      sent = result.ok;
      if (!sent) {
        logger.warn("jellyfin could not be refreshed", { reason: result.message });
      }
    } catch (error) {
      logger.error("jellyfin refresh failed", { error });
    } finally {
      sending = false;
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

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    changed(paths): void {
      if (paths.length === 0 || readConnection(settings) === null) {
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

    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
    refreshAll: () => refresh((libraries) => libraries),

    async connect(): Promise<ActionResult> {
      const connection = readConnection(settings);
      if (connection === null) {
        waiting.clear();
        clearTimer();
        lastError = null;
        return { ok: true, message: "Saved. Jellyfin is not refreshed until both are set." };
      }
      try {
        const libraries = await createJellyfinClient(connection).libraries();
        lastError = null;
        retryMs = firstRetryMs;
        if (waiting.size > 0) {
          clearTimer();
          schedule(0, flush);
        }
        return {
          ok: true,
          message:
            libraries.length === 0
              ? "Connected, but Jellyfin has no libraries yet."
              : `Connected to Jellyfin. Libraries: ${names(libraries)}.`,
        };
      } catch (error) {
        if (!(error instanceof JellyfinError)) {
          throw error;
        }
        lastError = error.message;
        return { ok: false, message: `Saved, but not connected. ${error.message}` };
      }
    },

    status: () => ({
      configured: readConnection(settings) !== null,
      pending: sending || waiting.size > 0,
      lastRefresh,
      error: lastError,
    }),

    stop(): void {
      stopped = true;
      clearTimer();
    },
  };
}
