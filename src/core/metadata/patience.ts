import { MusicBrainzError } from "./musicbrainz";

/** The client gives up after some seconds, which suits a person who waits; work in the background has more time. */
const PAUSES_MS = [15_000, 45_000];
const BUSY = new Set([429, 503, 504]);

export type Patience = <T>(task: () => Promise<T>) => Promise<T>;

async function defaultPause(ms: number): Promise<void> {
  await Bun.sleep(ms);
}

/**
 * Does a task again after a pause when MusicBrainz is busy. Once a task has failed after every pause,
 * the next ones do not wait until one goes well: an outage must not hold up a long list for hours.
 */
export function createPatience(pause: (ms: number) => Promise<void> = defaultPause): Patience {
  let waits = true;
  return async <T>(task: () => Promise<T>): Promise<T> => {
    for (let round = 0; ; round++) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one try after the other
        const result = await task();
        waits = true;
        return result;
      } catch (error) {
        if (!(error instanceof MusicBrainzError) || !BUSY.has(error.status)) {
          throw error;
        }
        const ms = waits ? PAUSES_MS[round] : undefined;
        if (ms === undefined) {
          waits = false;
          throw error;
        }
        // eslint-disable-next-line no-await-in-loop -- the pause before the next try
        await pause(ms);
      }
    }
  };
}
