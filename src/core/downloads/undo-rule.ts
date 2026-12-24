import type { DownloadChange } from "./service";
import type { DownloadRepository, DownloadRow } from "./types";

/** Statuses of a download that the client has to have. */
export const NEEDS_TORRENT: ReadonlySet<string> = new Set([
  "grabbed",
  "downloading",
  "paused",
  "completed",
]);

/** A torrent that another download of the same hash already stands for. */
export function isTaken(row: { readonly status: string } | null): boolean {
  return row !== null && row.status !== "deleted" && row.status !== "failed";
}

export interface UndoRefusal {
  /** Taken: the download, or its torrent, is in the queue again. */
  readonly result: "taken" | "changed";
  readonly message: string;
}

/** What has become of a download, as a clause after its title. */
const SINCE: Readonly<Record<string, string>> = {
  imported: "has been imported since",
  completed: "has finished downloading since",
  failed: "has failed since",
  deleted: "has been removed or replaced since",
  paused: "has been paused since",
  grabbed: "is running again",
  downloading: "is running again",
};

/** The statuses a change leaves a download in; only from these can it be undone. */
function leftIn(change: DownloadChange): readonly string[] {
  if (change.action === "paused") {
    return ["paused"];
  }
  if (change.action === "retried" && (change.replacedBy ?? null) !== null) {
    return ["deleted"];
  }
  // The poller moves a running download between these two.
  return ["grabbed", "downloading"];
}

/**
 * Why a change to a download can no longer be undone, or null while it can.
 * Undo history lists by this rule and the undo itself goes by it.
 */
export function undoRefusal(
  downloads: DownloadRepository,
  change: DownloadChange & { readonly releaseTitle: string },
): UndoRefusal | null {
  const { releaseTitle: title, action, previousStatus } = change;
  const download = downloads.findDownload(change.downloadId);
  if (download === null) {
    return { result: "changed", message: `${title} no longer exists.` };
  }
  const taken = { result: "taken", message: `${title} is already in the queue again.` } as const;
  if (action === "removed") {
    // Back in the queue already, as this download or as a newer one of the same torrent.
    const newest = downloads.findDownloadByClientId(download.clientId);
    return download.status !== "deleted" || (newest?.id !== download.id && isTaken(newest))
      ? taken
      : null;
  }
  if (action === "paused" && previousStatus === "paused") {
    return { result: "changed", message: `${title} was already paused; it stays paused.` };
  }
  if (leftIn(change).includes(download.status)) {
    return null;
  }
  const since = SINCE[download.status] ?? "has changed since";
  return { result: "changed", message: `${title} ${since}, so nothing was changed.` };
}

/** What to say when a row changed while its replacement was grabbed. */
export function keptNote(title: string, row: DownloadRow): string {
  return NEEDS_TORRENT.has(row.status)
    ? `${title} was changed meanwhile and is still in the queue, so both are in the queue.`
    : `${title} was changed meanwhile and was left as it is.`;
}
