import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../core/libraries";
import { createLibraryRepository } from "../core/library/repository";
import type { MissingTarget } from "../core/releases/wanted";
import { registerSnapshot } from "../core/undo";

export interface Unmonitored {
  readonly items: number;
  readonly episodes: number;
  /** Null when there was nothing to unmonitor. */
  readonly token: string | null;
  /** As in "1 wanted item and 2 wanted episodes". */
  readonly counted: string;
}

/** Stops searching for these, with a snapshot to undo it. */
export function unmonitorTargets(
  db: Database,
  targets: readonly Pick<MissingTarget, "itemId" | "episodeId">[],
  undo: { readonly module: LibraryModule | "both"; readonly backHref?: string },
): Unmonitored {
  const library = createLibraryRepository(db);
  const items = targets.filter((target) => target.episodeId === null);
  const episodes = targets.flatMap(({ episodeId }) => (episodeId === null ? [] : [episodeId]));
  db.transaction(() => {
    for (const { itemId } of items) {
      library.updateItemMonitor(itemId, false);
    }
    for (const episodeId of episodes) {
      library.updateEpisodeMonitor(episodeId, false);
    }
  })();
  const token =
    targets.length === 0
      ? null
      : registerSnapshot({
          kind: "monitor",
          ...undo,
          previous: new Map(items.map(({ itemId }) => [itemId, true])),
          episodes,
        });
  const counted = [
    { count: items.length, noun: "item" },
    { count: episodes.length, noun: "episode" },
  ]
    .filter(({ count }) => count > 0)
    .map(({ count, noun }) => `${String(count)} wanted ${noun}${count === 1 ? "" : "s"}`)
    .join(" and ");
  return { items: items.length, episodes: episodes.length, token, counted };
}
