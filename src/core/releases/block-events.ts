import type { DownloadRepository, LibraryRepository } from "../index";

export const BLOCKED_ON_REMOVAL = "Blocked when removed from the queue";
export const BLOCKED_ON_REPLACE = "Blocked when asking for another release";

export interface BlockEvent {
  readonly itemId: number | null;
  readonly episodeId: number | null;
  readonly releaseTitle: string;
  readonly reason: string;
}

/** Writes a block or an unblock to the history; a deleted item is left out of it. */
export function recordBlockEvent(
  repositories: {
    readonly downloads: DownloadRepository;
    readonly library: LibraryRepository;
  },
  eventType: "release_blocked" | "release_unblocked",
  { itemId, episodeId, releaseTitle, reason }: BlockEvent,
): void {
  const known = itemId !== null && repositories.library.findItemById(itemId) !== null;
  repositories.downloads.createHistory({
    itemId: known ? itemId : null,
    episodeId: known ? episodeId : null,
    eventType,
    data: { releaseTitle, reason },
  });
}
