/** Changes that arrive this close together are sent together. */
const GATHER_MS = 5000;
const FIRST_RETRY_MS = 60 * 1000;
const LAST_RETRY_MS = 60 * 60 * 1000;

export interface ChangeQueue {
  readonly add: (paths: readonly string[]) => void;
  /** Sends what is waiting at once, after a sign that the server answers. */
  readonly sendNow: () => void;
  readonly clear: () => void;
  readonly pending: () => boolean;
  readonly stop: () => void;
}

/**
 * Paths of changed files on their way to a server, kept in memory. `send` resolves
 * to false when it failed; the paths then wait for a later try, less often each time.
 */
export function createChangeQueue(options: {
  readonly send: (paths: readonly string[]) => Promise<boolean>;
  readonly gatherMs?: number | undefined;
  readonly firstRetryMs?: number | undefined;
}): ChangeQueue {
  const { send, gatherMs = GATHER_MS, firstRetryMs = FIRST_RETRY_MS } = options;
  const waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = firstRetryMs;
  let sending = false;
  let stopped = false;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(delay: number, run: () => Promise<void>): void {
    if (timer !== null || stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      // eslint-disable-next-line typescript/no-floating-promises -- send() reports failures
      run();
    }, delay);
    timer.unref();
  }

  async function flush(): Promise<void> {
    if (sending || waiting.size === 0) {
      return;
    }
    const paths = [...waiting];
    waiting.clear();
    sending = true;
    const sent = await send(paths);
    sending = false;
    if (sent) {
      retryMs = firstRetryMs;
      if (waiting.size > 0) {
        schedule(gatherMs, flush);
      }
      return;
    }
    for (const path of paths) {
      waiting.add(path);
    }
    schedule(retryMs, flush);
    retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
  }

  return {
    add(paths): void {
      if (paths.length === 0 || stopped) {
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
    sendNow(): void {
      retryMs = firstRetryMs;
      if (waiting.size > 0) {
        clearTimer();
        schedule(0, flush);
      }
    },
    clear(): void {
      waiting.clear();
      clearTimer();
    },
    pending: () => sending || waiting.size > 0,
    stop(): void {
      stopped = true;
      clearTimer();
    },
  };
}
