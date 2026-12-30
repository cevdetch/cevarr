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

/** A monitoring change, naming the movie or series when it was the only one. */
export function monitorUndone(db: Database, snapshot: UndoMonitorPayload): Undone {
  const library = createLibraryRepository(db);
  const repository = createVersionsRepository(db);
  const versions = [...(snapshot.versions ?? new Map<number, boolean>()).keys()];
  const items = [...snapshot.previous.keys()];
  const episodes = snapshot.episodes ?? [];
  const places = library.findEpisodePlaces(episodes);
  const owners = new Set([
    ...items,
    ...[...places.values()].map((place) => place.itemId),
    ...versions.flatMap((id) => repository.byId(id)?.itemId ?? []),
  ]);
  const [itemId] = owners;
  if (owners.size !== 1 || itemId === undefined) {
    const changed = [
      items.length === 0 ? "" : counted(items.length, "item"),
      episodes.length === 0 ? "" : counted(episodes.length, "episode"),
      versions.length === 0 ? "" : counted(versions.length, "version"),
    ].filter((part) => part !== "");
    return { what: `a monitoring change for ${changed.join(" and ")}` };
  }
  const [episodeId] = episodes;
  const parts = [
    ...(episodes.length === 0 ? [] : [counted(episodes.length, "episode")]),
    ...(versions.length === 0 ? [] : [counted(versions.length, "version")]),
  ];
  const of = parts.length === 0 ? "" : ` ${parts.join(" and ")} of`;
  return {
    what: `a monitoring change for${of}`,
    title: library.findItemById(itemId)?.title,
    itemId,
    episodeId: episodes.length === 1 && items.length === 0 ? (episodeId ?? null) : null,
  };
}
