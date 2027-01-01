/**
 * What a download is doing, whatever client it is in. Waiting: it cannot make progress now,
 * such as in the queue. Busy: the client checks or moves its files, so nothing about it is settled.
 */
export type ClientItemState = "waiting" | "downloading" | "paused" | "busy" | "completed" | "failed";

/** A download as its client reports it. */
export interface ClientItem {
  /** What the client knows it by; upper and lower case are the same. */
  readonly id: string;
  readonly name: string;
  readonly state: ClientItemState;
  /** Why it failed, naming the client; empty in any other state. */
  readonly error: string;
  /** The release itself is why it failed, so another one can do better. */
  readonly badRelease?: boolean;
  /** Why it does not move on, with what to do about it; it has not failed. */
  readonly warning?: string;
  /** From 0 to 1. */
  readonly progress: number;
  /** How long it still takes; absent when the client cannot say. */
  readonly secondsLeft?: number;
  readonly numSeeders: number;
  readonly numPeers: number;
  readonly savePath: string;
  /** Exact file or folder holding the data; empty when not reported. */
  readonly contentPath: string;
  readonly category: string;
  /** The client stopped it at one of its own seeding limits. */
  readonly finishedSeeding: boolean;
  /** Completion time in Unix milliseconds when reported by the client. */
  readonly completedAt?: number;
  /** Share ratio when reported by a torrent client. */
  readonly ratio?: number;
}

/** Upper bound for Unix-second timestamps (filters out sentinel values like UINT32_MAX). */
const MAX_UNIX_SECONDS = 4_000_000_000;

/** Converts a client-reported Unix-seconds timestamp to Unix milliseconds, ignoring sentinels. */
export function unixSecondsToMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < MAX_UNIX_SECONDS
    ? Math.trunc(value) * 1000
    : undefined;
}

/** What it takes to add a torrent again after its removal. */
export interface RemovedTorrent {
  readonly hash: string;
  /** The .torrent file; null when the client cannot export it. */
  readonly file: Blob | null;
  readonly magnet: string;
  readonly category: string;
  readonly savePath: string;
  /** Whether the client chooses the folder by category. */
  readonly automaticFolder: boolean;
}

/** A program that downloads releases. Its adapter is the only code that knows its words and states. */
export interface DownloadClient {
  readonly login: () => Promise<void>;
  /** Hands over a release and returns the id the client gave it. */
  readonly add: (options: {
    readonly link: string;
    readonly category: string;
    readonly savePath: string | null;
    readonly expectedName?: string;
  }) => Promise<string>;
  readonly list: () => Promise<readonly ClientItem[]>;
  readonly ensureCategory: (options: { readonly category: string; readonly savePath: string }) => Promise<void>;
  readonly pause: (id: string) => Promise<void>;
  readonly resume: (id: string) => Promise<void>;
  readonly remove: (id: string, deleteFiles: boolean) => Promise<void>;
  /** What `restore` needs later. Null when the client does not have it. */
  readonly capture: (id: string) => Promise<RemovedTorrent | null>;
  /** Adds it again and waits until the client lists it. */
  readonly restore: (removed: RemovedTorrent, paused: boolean) => Promise<void>;
}
