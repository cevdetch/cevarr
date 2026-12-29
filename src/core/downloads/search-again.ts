import { isLibraryModule } from "../libraries";
import type { DownloadsDeps } from "../modules";
import { searchAndGrab } from "../search-and-grab";
import type { DownloadRow } from "./types";

type Search = NonNullable<DownloadsDeps["search"]>;

/** Searches for what the removed download was for: its episodes, else its item. */
export async function searchAgain(
  context: DownloadsDeps,
  search: Search,
  download: DownloadRow,
): Promise<{
  readonly type: "success" | "error" | "info";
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
