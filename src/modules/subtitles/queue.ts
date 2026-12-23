export interface SerialQueue {
  /** Runs the task after every earlier one; null once the queue is stopped. */
  readonly run: <Result>(task: () => Promise<Result> | Result) => Promise<Result | null>;
  /** Drops the waiting tasks and resolves when the running one has ended. */
  readonly stop: () => Promise<void>;
  /** Resolves when everything queued so far has ended. */
  readonly idle: () => Promise<void>;
  readonly stopped: () => boolean;
}

/** Waits for a task, whose failure does not hold up the ones behind it. */
async function settle(task: Promise<unknown>): Promise<void> {
  await Promise.allSettled([task]);
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let stopped = false;

  async function idle(): Promise<void> {
    await tail;
  }

  return {
    // eslint-disable-next-line typescript/require-await -- the caller awaits the queued task itself
    async run<Result>(task: () => Promise<Result> | Result): Promise<Result | null> {
      const previous = tail;
      const next = (async (): Promise<Result | null> => {
        await previous;
        return stopped ? null : task();
      })();
      tail = settle(next);
      return next;
    },
    async stop(): Promise<void> {
      stopped = true;
      await idle();
    },
    idle,
    stopped: () => stopped,
  };
}
