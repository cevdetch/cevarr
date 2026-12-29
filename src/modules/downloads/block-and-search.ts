import type { DownloadsDeps } from "../../core/modules";
import type { DownloadRow } from "../../core/downloads/types";
import { createReleasesRepository } from "../../core/releases/repository";
import { BLOCKED_ON_REMOVAL, recordBlockEvent } from "../../core/releases/block-events";
import { searchAgain } from "../../core/downloads/search-again";
import type { UndoDownloadPayload } from "../../core/undo";

export interface BlockOutcome {
  readonly snapshot: Pick<UndoDownloadPayload, "blocked" | "replacedBy">;
  readonly type: "success" | "error" | "info";
  /** What happened to the block and to the search. */
  readonly message: string;
}

type Search = NonNullable<DownloadsDeps["search"]>;

/** Blocks the release of a removed download, then searches for another one. */
export async function blockAndSearch(
  context: DownloadsDeps,
  search: Search,
  download: DownloadRow,
): Promise<BlockOutcome> {
  const releases = createReleasesRepository(search.db);
  const { releaseTitle, itemId, episodeId, indexerId } = download;
  let blocked: UndoDownloadPayload["blocked"];
  // The download is already removed: a failure here must not cost its undo.
  try {
    if (!releases.isBlocklisted(releaseTitle)) {
      const createdAt = new Date().toISOString();
      const reason = BLOCKED_ON_REMOVAL;
      const id = releases.addToBlocklist({ itemId, releaseTitle, indexerId, reason, createdAt });
      blocked = { id, createdAt };
      recordBlockEvent(context, "release_blocked", { itemId, episodeId, releaseTitle, reason });
    }
  } catch (error) {
    context.logger.error("block on removal failed", {
      downloadId: download.id,
      error: error instanceof Error ? error.message : String(error),
    });
    if (blocked === undefined) {
      return {
        snapshot: {},
        type: "error",
        message: "The release could not be blocked, so nothing was searched for.",
      };
    }
  }
  const found = await searchAgain(context, search, download);
  const state = blocked === undefined ? "The release was already blocked." : "The release is now blocked.";
  return {
    snapshot: { blocked, replacedBy: found.grabbed },
    type: found.type,
    message: `${state} ${found.message}`,
  };
}
