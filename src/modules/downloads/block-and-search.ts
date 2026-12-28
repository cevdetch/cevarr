import { isLibraryModule } from "../../core/libraries";
import type { DownloadsDeps } from "../../core/modules";
import type { DownloadRow } from "../../core/downloads/types";
import { createReleasesRepository } from "../../core/releases/repository";
import { BLOCKED_ON_REMOVAL, recordBlockEvent } from "../../core/releases/block-events";
import { searchAndGrab } from "../../core/search-and-grab";
import type { UndoDownloadPayload } from "../../core/undo";

export interface BlockOutcome {
  readonly snapshot: Pick<UndoDownloadPayload, "blocked" | "replacedBy">;
  readonly type: "success" | "error" | "info";
  /** What happened to the block and to the search. */
  readonly message: string;
}

type Search = NonNullable<DownloadsDeps["search"]>;

/** Searches for what the removed download was for: its episodes, else its item. */
async function searchAgain(
  context: DownloadsDeps,
  search: Search,
  download: DownloadRow,
): Promise<{
  readonly type: BlockOutcome["type"];
  readonly message: string;
  readonly grabbed: string | null;
}> {
  const item = download.itemId === null ? null : context.library.findItemById(download.itemId);
  if (item === null || !isLibraryModule(item.module)) {
    return {
      type: "info",
      message: "Nothing was searched for: no library item is linked to it.",
      grabbed: null,
    };
  }
  try {
    const episodeIds = new Set(search.grabDecision.episodesOf(item.id, download.releaseTitle));
    if (download.episodeId !== null) {
      episodeIds.add(download.episodeId);
    }
    const result = await searchAndGrab(
      {
        db: search.db,
        indexers: search.indexers,
        grabDecision: search.grabDecision,
        seenReleases: search.seenReleases,
        logger: context.logger,
        settings: context.settings,
        library: context.library,
        downloads: context.downloads,
        downloadsService: context.downloadsService,
      },
      { module: item.module, item, episodeIds: episodeIds.size === 0 ? undefined : episodeIds },
    );
    // A message that already points to Manual search needs no second mention.
    const next =
      result.noReplacement === true && !result.message.includes("Manual search")
        ? " Manual search on the item page can look further."
        : "";
    // With no word from the grab, an error means the search could not run. The
    // release is blocked all the same, so that is news rather than a failure.
    const unsearched = result.type === "error" && result.noReplacement === undefined;
    return {
      type: unsearched ? "info" : result.type,
      message: `${result.message}${next}`,
      grabbed: result.grabbed ? result.releaseTitle : null,
    };
  } catch (error) {
    context.logger.error("search after removal failed", {
      downloadId: download.id,
      error: error instanceof Error ? error.message : String(error),
    });
    // The release is removed and blocked; only the search is left to do.
    return {
      type: "info",
      message: "Search failed. Search again from the item page.",
      grabbed: null,
    };
  }
}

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
  const state =
    blocked === undefined ? "The release was already blocked." : "The release is now blocked.";
  return {
    snapshot: { blocked, replacedBy: found.grabbed },
    type: found.type,
    message: `${state} ${found.message}`,
  };
}
