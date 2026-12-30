import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../core/libraries";
import { createLibraryRepository } from "../core/library/repository";
import { createVersionsRepository } from "../core/library/versions";
import type { MissingTarget } from "../core/releases/wanted";
import { registerSnapshot } from "../core/undo";
import { countOf } from "./html";

export interface Unmonitored {
  readonly items: number;
  readonly episodes: number;
  readonly versions: number;
  /** Null when there was nothing to unmonitor. */
  readonly token: string | null;
  /** As in "Unmonitored 1 wanted item and 2 wanted episodes." */
  readonly message: string;
}

/** Stops searching for these, with a snapshot to undo it. A further version stops alone, its title goes on. */
export function unmonitorTargets(
  db: Database,
  targets: readonly Pick<MissingTarget, "itemId" | "episodeId" | "versionId">[],
  undo: { readonly module: LibraryModule | "both"; readonly backHref?: string },
): Unmonitored {
  const library = createLibraryRepository(db);
  const versions = createVersionsRepository(db);
  const items = targets.filter((target) => target.episodeId === null && target.versionId === null);
  const ofEpisodes = targets.filter(({ episodeId }) => episodeId !== null);
  // An episode is monitored for all versions of its series at once.
  const episodes = [...new Set(ofEpisodes.flatMap(({ episodeId }) => episodeId ?? []))];
  const paused = targets.flatMap(({ episodeId, versionId }) =>
    episodeId === null && versionId !== null ? [versionId] : [],
  );
  db.transaction(() => {
    for (const { itemId } of items) {
      library.updateItemMonitor(itemId, false);
    }
    for (const episodeId of episodes) {
      library.updateEpisodeMonitor(episodeId, false);
    }
    for (const versionId of paused) {
      versions.update(versionId, { monitor: false });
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
          versions: new Map(paused.map((versionId) => [versionId, true])),
        });
  const counted = [
    { count: items.length, noun: "item" },
    { count: episodes.length, noun: "episode" },
    { count: paused.length, noun: "version" },
  ]
    .filter(({ count }) => count > 0)
    .map(({ count, noun }) => countOf(count, `wanted ${noun}`));
  const last = counted.pop() ?? "";
  // The state of a title governs all of its versions.
  const goesOn = (of: readonly { readonly itemId: number }[]): boolean =>
    versions.ofItems(of.map(({ itemId }) => itemId)).some(({ monitor }) => monitor);
  const note = [
    goesOn(items) ? " Their further versions are not searched for either." : "",
    goesOn(ofEpisodes) ? " An episode that is not monitored is not searched for in any version." : "",
  ].join("");
  return {
    items: items.length,
    episodes: episodes.length,
    versions: paused.length,
    token,
    message: `Unmonitored ${counted.length === 0 ? last : `${counted.join(", ")} and ${last}`}.${note}`,
  };
}
