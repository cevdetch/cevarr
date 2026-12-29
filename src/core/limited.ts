/** Runs the task for every value, at most `limit` at a time. */
export async function forEachLimited<T>(
  values: readonly T[],
  limit: number,
  task: (value: T) => Promise<void>,
): Promise<void> {
  // The workers share one iterator, so each value is taken once.
  const waiting = values.values();
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const value of waiting) {
        // eslint-disable-next-line no-await-in-loop -- one worker takes one value at a time
        await task(value);
      }
    }),
  );
}
