import type { Database } from "bun:sqlite";
import type { ClientItem } from "./client";

/** A longer gap between two answers was not watched, such as while the machine slept. */
const LONGEST_GAP_MS = 10 * 60 * 1000;
/** Kept as it is: stored errors start with it. */
const STALLED = "Stalled download timeout";
const REMOVED = ", removed";

export function stalledReason(idleMs: number): string {
  return `${STALLED} (${String(Math.round(idleMs / 60_000))}min)${REMOVED}`;
}

/** Whether Cevarr removed the download on its own, to look for another release. */
export function isAutomaticRemoval(reason: unknown): boolean {
  return typeof reason === "string" && reason.endsWith(REMOVED);
}

/** The reason of a download that failed because of its release. */
export function badReleaseReason(error: string): string {
  return `${error}${REMOVED}`;
}

export interface StallClock {
  /** The client answered: how long it has been watched since its last answer. */
  readonly answered: (clientId: number) => number;
  /** The client did not answer, so the time until its next answer does not count. */
  readonly silent: (clientId: number) => void;
  /** Adds the time watched to a torrent that did not move, and returns its time without progress. */
  readonly observe: (downloadId: number, torrent: Pick<ClientItem, "progress" | "state">, watchedMs: number) => number;
}

/** Counts the time without progress in the database, so that a restart does not start it again. */
export function createStallClock(db: Database): StallClock {
  const lastAnswer = new Map<number, number>();
  return {
    answered(clientId): number {
      const now = Date.now();
      const watched = now - (lastAnswer.get(clientId) ?? now);
      lastAnswer.set(clientId, now);
      return Math.min(Math.max(watched, 0), LONGEST_GAP_MS);
    },
    silent(clientId): void {
      lastAnswer.delete(clientId);
    },
    observe(downloadId, { progress, state }, watchedMs): number {
      const added = state === "downloading" ? watchedMs : 0;
      const row = db
        .query<{ idle_ms: number }, [number, number, number, number]>(
          `UPDATE downloads
           SET idle_ms = CASE WHEN seen_progress = ? THEN idle_ms + ? ELSE 0 END, seen_progress = ?
           WHERE id = ? RETURNING idle_ms`,
        )
        .get(progress, added, progress, downloadId);
      return row?.idle_ms ?? 0;
    },
  };
}
