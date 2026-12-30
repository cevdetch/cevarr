import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import type { LibraryRepository } from "../library/repository";
import { createWanted } from "../releases/wanted";
import type { ItemStatus, Wanted } from "../releases/wanted";
import type { SettingsService } from "../settings";
import type { RequestSources, RequestTitle } from "./types";

type LibraryState = "searching" | "upcoming" | "downloading" | "ready";

/** How the library item is doing; without one that is looked for, what the admin decided. "dropped" was approved once. */
export type RequestState = LibraryState | "waiting" | "refused" | "dropped";

export interface MemberRequest extends RequestTitle {
  readonly id: number;
  readonly library: LibraryModule;
  readonly createdAt: string;
  readonly state: RequestState;
  /** Why the admin refused it; empty when no reason was given. */
  readonly refusal: string;
}

/** A request the admin has to decide on. */
export interface OpenRequest extends MemberRequest {
  readonly userId: string;
  readonly member: string;
  /** The library item, when the title is there without being looked for. */
  readonly itemId: number | null;
}

/** Why a title cannot be asked for: it is in the library, or someone asked for it already. */
export type Taken = LibraryState | "mine" | "asked";

export type AskResult = "added" | "limit" | Taken;

export interface Requests {
  /** The member's own, the newest first; those for a library not in use are left out. */
  readonly listOf: (userId: string) => readonly MemberRequest[];
  readonly taken: (userId: string, library: LibraryModule, providerId: string) => Taken | null;
  readonly ask: (userId: string, library: LibraryModule, title: RequestTitle) => AskResult;
  /** Takes a request that brings nothing off the member's list. False when it is not theirs, or under way. */
  readonly withdraw: (userId: string, id: number) => boolean;
  /** Of all members, the oldest first. */
  readonly waiting: () => readonly OpenRequest[];
  /** Records the decision; a refusal comes with its reason, which can be empty. */
  readonly decide: (id: number, refusal: string | null) => void;
  /** The requests for this item that are complete for the first time. Each is given once. */
  readonly arrived: (itemId: number) => readonly OpenRequest[];
}

interface RequestRow {
  readonly id: number;
  readonly library: string;
  readonly provider_id: string;
  readonly title: string;
  readonly year: number | null;
  readonly detail: string;
  readonly picture: string | null;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly refusal: string | null;
  readonly user_id: string;
  readonly username: string;
}

const STATES: Readonly<Record<Exclude<ItemStatus, "missing">, LibraryState>> = {
  available: "ready",
  downloading: "downloading",
  wanted: "searching",
  upcoming: "upcoming",
};

export const WITHDRAWABLE: ReadonlySet<RequestState> = new Set(["waiting", "refused", "dropped"]);

const REQUEST_ROWS = `SELECT r.id, r.library, r.provider_id, r.title, r.year, r.detail, r.picture, r.created_at,
    r.decided_at, r.refusal, r.user_id, u.username
  FROM requests r JOIN users u ON u.id = r.user_id`;

type StateOf = (itemId: number | null, statuses: ReadonlyMap<number, ItemStatus>) => LibraryState | null;

/** How each item is doing for a member: a further version still looked for does not hold it back. */
function statusesOf(wanted: Wanted, itemIds: readonly number[]): ReadonlyMap<number, ItemStatus> {
  const complete = wanted.complete(itemIds);
  return new Map([...wanted.statuses(itemIds)].map(([id, status]) => [id, complete.has(id) ? "available" : status]));
}

function createStateOf(items: Pick<LibraryRepository, "findItemById">): StateOf {
  return (itemId, statuses) => {
    const status = itemId === null ? undefined : statuses.get(itemId);
    if (itemId === null || status === undefined) {
      return null;
    }
    if (status !== "missing") {
      return STATES[status];
    }
    // Without a file and not monitored, nothing brings it in: that takes the admin.
    return items.findItemById(itemId)?.monitor === true ? "searching" : null;
  };
}

/** What became of a request while the library does nothing about it. */
function decisionOn({ decided_at: decidedAt, refusal }: RequestRow): RequestState {
  if (decidedAt === null) {
    return "waiting";
  }
  return refusal === null ? "dropped" : "refused";
}

interface RequestsDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly sources: RequestSources;
}

type ReadRows = (rows: readonly RequestRow[]) => readonly OpenRequest[];

/** Fills in how each title is doing; those for a library not in use are left out. */
function createReader({ db, settings, sources }: RequestsDeps): ReadRows {
  const stateOf = createStateOf(createLibraryRepository(db));
  const wanted = createWanted({ db, settings });
  return (rows) => {
    const known = rows.flatMap((row) => {
      const { library } = row;
      const source = isLibraryModule(library) ? sources.get(library) : undefined;
      return isLibraryModule(library) && source !== undefined
        ? [{ row, library, itemId: source.itemId(row.provider_id) }]
        : [];
    });
    const itemIds = known.flatMap(({ itemId }) => (itemId === null ? [] : [itemId]));
    const statuses = statusesOf(wanted, itemIds);
    return known.map(({ row, library, itemId }) => ({
      id: row.id,
      library,
      providerId: row.provider_id,
      title: row.title,
      year: row.year,
      detail: row.detail,
      picture: row.picture,
      createdAt: row.created_at,
      state: stateOf(itemId, statuses) ?? decisionOn(row),
      refusal: row.refusal ?? "",
      userId: row.user_id,
      member: row.username,
      itemId,
    }));
  };
}

function arrivedNow(db: Readonly<Database>, read: ReadRows, itemId: number): readonly OpenRequest[] {
  const rows = db
    .query<RequestRow, [number]>(
      `${REQUEST_ROWS} WHERE r.ready_at IS NULL AND r.type = (SELECT type FROM items WHERE id = ?) ORDER BY r.id`,
    )
    .all(itemId);
  const ready = read(rows).filter((request) => request.itemId === itemId && request.state === "ready");
  const now = new Date().toISOString();
  for (const { id } of ready) {
    db.prepare("UPDATE requests SET ready_at = ? WHERE id = ?").run(now, id);
  }
  return ready;
}

export function createRequests(options: RequestsDeps): Requests {
  const { db, settings, sources } = options;
  const stateOf = createStateOf(createLibraryRepository(db));
  const wanted = createWanted({ db, settings });
  const read = createReader(options);

  function listOf(userId: string): readonly MemberRequest[] {
    return read(db.query<RequestRow, [string]>(`${REQUEST_ROWS} WHERE r.user_id = ? ORDER BY r.id DESC`).all(userId));
  }

  function taken(userId: string, library: LibraryModule, providerId: string): Taken | null {
    const itemId = sources.get(library)?.itemId(providerId) ?? null;
    const state = stateOf(itemId, statusesOf(wanted, itemId === null ? [] : [itemId]));
    if (state !== null) {
      return state;
    }
    const asked = db
      .query<{ user_id: string }, [string, string]>(
        "SELECT user_id FROM requests WHERE type = ? AND provider_id = ? AND decided_at IS NULL",
      )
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
    ask: (userId, library, { providerId, title, year, detail, picture }): AskResult => {
      const reason = taken(userId, library, providerId);
      if (reason !== null) {
        return reason;
      }
      const open = listOf(userId).filter(({ state }) => state === "waiting").length;
      if (open >= readCoreSettings(settings).openRequests) {
        return "limit";
      }
      // Asking again takes the place of what was refused or dropped.
      db.prepare("DELETE FROM requests WHERE user_id = ? AND type = ? AND provider_id = ?").run(
        userId,
        libraryFor(library).itemType,
        providerId,
      );
      db.prepare(
        `INSERT INTO requests (user_id, library, type, provider_id, title, year, detail, picture, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        userId,
        library,
        libraryFor(library).itemType,
        providerId,
        title,
        year,
        detail,
        picture,
        new Date().toISOString(),
      );
      return "added";
    },
    withdraw: (userId, id): boolean => {
      const request = listOf(userId).find((entry) => entry.id === id);
      if (request === undefined || !WITHDRAWABLE.has(request.state)) {
        return false;
      }
      db.prepare("DELETE FROM requests WHERE id = ? AND user_id = ?").run(id, userId);
      return true;
    },
    waiting: () =>
      read(db.query<RequestRow, []>(`${REQUEST_ROWS} WHERE r.decided_at IS NULL ORDER BY r.id`).all()).filter(
        ({ state }) => state === "waiting",
      ),
    arrived: (itemId) => arrivedNow(db, read, itemId),
    decide: (id, refusal): void => {
      db.prepare("UPDATE requests SET decided_at = ?, refusal = ? WHERE id = ? AND decided_at IS NULL").run(
        new Date().toISOString(),
        refusal,
        id,
      );
    },
  };
}
