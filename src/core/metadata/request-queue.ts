export interface RunOptions {
  readonly urgent?: boolean;
}

export interface RequestQueue {
  readonly run: <T>(task: () => Promise<T>, options?: RunOptions) => Promise<T>;
}

export interface RequestQueueOptions {
  readonly spacingMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

interface Turn {
  readonly start: (value: null) => void;
  readonly finished: Promise<null>;
}

/** One task at a time, with their starts at least `spacingMs` apart. */
export function createRequestQueue(options: RequestQueueOptions): RequestQueue {
  const { spacingMs, now, sleep } = options;
  const urgent: Turn[] = [];
  const waiting: Turn[] = [];
  let lastStart = Number.NEGATIVE_INFINITY;
  let draining = false;

  async function drain(): Promise<void> {
    draining = true;
    while (urgent.length > 0 || waiting.length > 0) {
      const delay = lastStart + spacingMs - now();
      if (delay > 0) {
        // eslint-disable-next-line no-await-in-loop -- the pause between two starts
        await sleep(delay);
      }
      // Picked after the pause, so an urgent task that arrived during it goes first.
      const turn = urgent.shift() ?? waiting.shift();
      if (turn !== undefined) {
        lastStart = now();
        turn.start(null);
        // eslint-disable-next-line no-await-in-loop -- one task at a time
        await turn.finished;
      }
    }
    draining = false;
  }

  return {
    run: async <T>(task: () => Promise<T>, runOptions?: RunOptions): Promise<T> => {
      const started = Promise.withResolvers<null>();
      const finished = Promise.withResolvers<null>();
      const list = runOptions?.urgent === true ? urgent : waiting;
      list.push({ start: started.resolve, finished: finished.promise });
      if (!draining) {
        // eslint-disable-next-line typescript/no-floating-promises -- runs until the queue is empty
        drain();
      }
      await started.promise;
      try {
        return await task();
      } finally {
        finished.resolve(null);
      }
    },
  };
}
