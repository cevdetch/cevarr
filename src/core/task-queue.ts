export interface TaskQueue {
  readonly add: (task: () => Promise<void>) => void;
  readonly settled: () => Promise<void>;
}

/** Runs tasks one after the other, behind whatever asked for them. A task must not throw. */
export function createTaskQueue(): TaskQueue {
  let background: Promise<void> = Promise.resolve();
  return {
    add: (task) => {
      const before = background;
      background = (async (): Promise<void> => {
        await before;
        await task();
      })();
    },
    settled: async () => {
      await background;
    },
  };
}
