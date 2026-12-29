import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import type { LibraryRepository } from "../library/repository";
import { createWanted } from "../releases/wanted";
import type { ItemStatus } from "../releases/wanted";
import type { SettingsService } from "../settings";
import type { RequestSources, RequestTitle } from "./types";

/** "waiting" until the admin takes it up; after that, how the library item is doing. */
export type RequestState = "waiting" | "searching" | "upcoming" | "downloading" | "ready";

export interface MemberRequest extends RequestTitle {
  readonly id: number;
  readonly library: LibraryModule;
  readonly createdAt: string;
  readonly state: RequestState;
}

/** Why a title cannot be asked for: it is in the library, or someone asked for it already. */
export type Taken = Exclude<RequestState, "waiting"> | "mine" | "asked";

export type AskResult = "added" | "limit" | Taken;

export interface Requests {
  /** The member's own, the newest first; those for a library not in use are left out. */
  readonly listOf: (userId: string) => readonly MemberRequest[];
  readonly taken: (userId: string, library: LibraryModule, providerId: string) => Taken | null;
  readonly ask: (userId: string, library: LibraryModule, title: RequestTitle) => AskResult;
  /** False when it is not the member's, or no longer waiting. */
  readonly withdraw: (userId: string, id: number) => boolean;
}

interface RequestRow {
  readonly id: number;
  readonly library: string;
  readonly provider_id: string;
  readonly title: string;
  readonly year: number | null;
  readonly detail: string;
  readonly created_at: string;
}

const STATES: Readonly<Record<Exclude<ItemStatus, "missing">, RequestState>> = {
  available: "ready",
  downloading: "downloading",
  wanted: "searching",
  upcoming: "upcoming",
};

type StateOf = (itemId: number | null, statuses: ReadonlyMap<number, ItemStatus>) => RequestState;

function createStateOf(items: Pick<LibraryRepository, "findItemById">): StateOf {
  return (itemId, statuses) => {
    const status = itemId === null ? undefined : statuses.get(itemId);
    if (itemId === null || status === undefined) {
      return "waiting";
    }
    if (status !== "missing") {
      return STATES[status];
    }
    // Without a file and not monitored, nothing brings it in: that takes the admin.
    return items.findItemById(itemId)?.monitor === true ? "searching" : "waiting";
  };
}

export function createRequests(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly sources: RequestSources;
}): Requests {
  const { db, settings, sources } = options;
  const stateOf = createStateOf(createLibraryRepository(db));
  const wanted = createWanted({ db, settings });

  function listOf(userId: string): readonly MemberRequest[] {
    const rows = db
      .query<RequestRow, [string]>(
        `SELECT id, library, provider_id, title, year, detail, created_at
         FROM requests WHERE user_id = ? ORDER BY id DESC`,
      )
      .all(userId)
      .flatMap((row) => {
        const { library } = row;
        const source = isLibraryModule(library) ? sources.get(library) : undefined;
        return isLibraryModule(library) && source !== undefined
          ? [{ row, library, itemId: source.itemId(row.provider_id) }]
          : [];
      });
    const statuses = wanted.statuses(rows.flatMap(({ itemId }) => (itemId === null ? [] : [itemId])));
    return rows.map(({ row, library, itemId }) => ({
      id: row.id,
      library,
      providerId: row.provider_id,
      title: row.title,
      year: row.year,
      detail: row.detail,
      createdAt: row.created_at,
      state: stateOf(itemId, statuses),
    }));
  }

  function taken(userId: string, library: LibraryModule, providerId: string): Taken | null {
    const itemId = sources.get(library)?.itemId(providerId) ?? null;
    const state = stateOf(itemId, wanted.statuses(itemId === null ? [] : [itemId]));
    if (state !== "waiting") {
      return state;
    }
    const asked = db
      .query<{ user_id: string }, [string, string]>("SELECT user_id FROM requests WHERE type = ? AND provider_id = ?")
      .get(libraryFor(library).itemType, providerId);
    if (asked === null) {
      return null;
    }
    return asked.user_id === userId ? "mine" : "asked";
  }

  return {
    listOf,
    taken,
    // Nothing waits in between, so two requests at once cannot both pass the checks.
    ask: (userId, library, { providerId, title, year, detail }): AskResult => {
      const reason = taken(userId, library, providerId);
      if (reason !== null) {
        return reason;
      }
      const open = listOf(userId).filter(({ state }) => state === "waiting").length;
      if (open >= readCoreSettings(settings).openRequests) {
        return "limit";
      }
      db.prepare(
        `INSERT INTO requests (user_id, library, type, provider_id, title, year, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(userId, library, libraryFor(library).itemType, providerId, title, year, detail, new Date().toISOString());
      return "added";
    },
    withdraw: (userId, id): boolean => {
      const request = listOf(userId).find((entry) => entry.id === id);
      if (request?.state !== "waiting") {
        return false;
      }
      db.prepare("DELETE FROM requests WHERE id = ? AND user_id = ?").run(id, userId);
      return true;
    },
  };
}
