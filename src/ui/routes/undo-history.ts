import type { Database } from "bun:sqlite";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import type { UndoMonitorPayload } from "../../core/undo";

export interface Undone {
  /** What was undone, worded to be followed by the name in quotes if there is one. */
  readonly what: string;
  readonly title?: string | undefined;
  readonly releaseTitle?: string;
  readonly itemId?: number | null;
  readonly episodeId?: number | null;
}

/** Adds one history row for an undo, linked to the item while it exists. */
export function recordUndone(db: Database, undone: Undone): void {
  const { what, title, releaseTitle, itemId = null, episodeId = null } = undone;
  const exists = itemId !== null && createLibraryRepository(db).findItemById(itemId) !== null;
  createDownloadRepository(db).createHistory({
    itemId: exists ? itemId : null,
    episodeId: exists ? episodeId : null,
    eventType: "undone",
    data: {
      what,
      ...(title === undefined ? {} : { title }),
      ...(releaseTitle === undefined ? {} : { releaseTitle }),
    },
  });
}

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function seasonOwners(db: Database, seasonIds: readonly number[]): readonly number[] {
  if (seasonIds.length === 0) {
    return [];
  }
  return db
    .query<{ itemId: number }, [string]>(
      "SELECT series_id AS itemId FROM seasons WHERE id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(seasonIds))
    .map(({ itemId }) => itemId);
}

function countedParts(counts: readonly (readonly [number, string])[]): string[] {
  return counts.filter(([count]) => count > 0).map(([count, noun]) => counted(count, noun));
}

/** A monitoring change, naming the movie or series when it was the only one. */
export function monitorUndone(db: Database, snapshot: UndoMonitorPayload): Undone {
  const library = createLibraryRepository(db);
  const repository = createVersionsRepository(db);
  const versions = [...(snapshot.versions ?? new Map<number, boolean>()).keys()];
  const items = [...snapshot.previous.keys()];
  const seasons = [...(snapshot.seasons ?? new Map<number, boolean>()).keys()];
  const episodes = [...new Set([...(snapshot.episodes ?? []), ...(snapshot.previousEpisodes?.keys() ?? [])])];
  const places = library.findEpisodePlaces(episodes);
  const owners = new Set([
    ...items,
    ...seasonOwners(db, seasons),
    ...[...places.values()].map((place) => place.itemId),
    ...versions.flatMap((id) => repository.byId(id)?.itemId ?? []),
  ]);
  const [itemId] = owners;
  if (owners.size !== 1 || itemId === undefined) {
    const changed = countedParts([
      [items.length, "item"],
      [seasons.length, "season"],
      [episodes.length, "episode"],
      [versions.length, "version"],
    ]);
    return { what: `a monitoring change for ${changed.join(" and ")}` };
  }
  const [episodeId] = episodes;
  const parts = countedParts([
    [seasons.length, "season"],
    [episodes.length, "episode"],
    [versions.length, "version"],
  ]);
  const of = parts.length === 0 ? "" : ` ${parts.join(" and ")} of`;
  return {
    what: `a monitoring change for${of}`,
    title: library.findItemById(itemId)?.title,
    itemId,
    episodeId: episodes.length === 1 && items.length === 0 && seasons.length === 0 ? (episodeId ?? null) : null,
  };
}
