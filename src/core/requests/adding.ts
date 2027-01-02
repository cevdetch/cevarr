import { isLibraryModule } from "../libraries";
import type { LibraryRepository } from "../library/repository";
import { searchAndGrab } from "../search-and-grab";
import type { SearchAndGrabDeps } from "../search-and-grab";
import { createTaskQueue } from "../task-queue";
import type { AddChoice } from "./types";

/** Monitors a title that is in the library but that nothing looks for. Its profile stays. */
export function monitorAgain(library: LibraryRepository, itemId: number, { rootFolderId }: AddChoice): void {
  if (library.findItemById(itemId)?.rootFolderId === null) {
    library.updateItemRootFolder(itemId, rootFolderId);
  }
  const seasons = library.findSeasonsBySeries(itemId);
  const episodes = library.findEpisodesBySeries(itemId);
  // A choice of seasons or episodes stands; without any, monitoring the series would bring nothing.
  if (
    seasons.every(({ monitored: seasonMonitored }) => !seasonMonitored) &&
    episodes.every(({ monitored: episodeMonitored }) => !episodeMonitored)
  ) {
    const episodesBySeason = Map.groupBy(episodes, ({ seasonId }) => seasonId);
    for (const { id } of seasons.filter(({ seasonNumber }) => seasonNumber !== 0)) {
      library.updateSeasonMonitor(id, true);
      for (const episode of episodesBySeason.get(id) ?? []) {
        library.updateEpisodeMonitor(episode.id, true);
      }
    }
  }
  library.updateItemMonitor(itemId, true);
}

/** Searches for added titles one after the other, without keeping anyone waiting. */
export function createLaterSearch(context: SearchAndGrabDeps): (itemId: number) => void {
  const queue = createTaskQueue();
  return (itemId) => {
    queue.add(async (): Promise<void> => {
      try {
        const item = context.library.findItemById(itemId);
        if (item !== null && isLibraryModule(item.module)) {
          await searchAndGrab(context, { module: item.module, item });
        }
      } catch (error) {
        // The title stays wanted, so the daily search looks again.
        context.logger.error("search for a requested title failed", {
          itemId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };
}
