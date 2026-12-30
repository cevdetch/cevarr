import type { ClientItem } from "./client";

/** How long downloads still take, as their clients said at the last poll. */
export interface TimeLeft {
  readonly note: (clientId: number, items: readonly ClientItem[]) => void;
  readonly forget: (clientId: number) => void;
  /** In seconds; null when the client gave no time. */
  readonly of: (download: { readonly downloadClientId: number; readonly clientId: string }) => number | null;
}

export function createTimeLeft(): TimeLeft {
  const byClient = new Map<number, ReadonlyMap<string, number>>();
  return {
    note(clientId, items): void {
      const times = items.flatMap(({ id, secondsLeft }) =>
        secondsLeft === undefined ? [] : [[id.toLowerCase(), secondsLeft] as const],
      );
      byClient.set(clientId, new Map(times));
    },
    forget(clientId): void {
      byClient.delete(clientId);
    },
    of: ({ downloadClientId, clientId }) => byClient.get(downloadClientId)?.get(clientId.toLowerCase()) ?? null,
  };
}
