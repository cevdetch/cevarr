/* Short-lived undo snapshot store for destructive actions.
 *
 * Each snapshot is keyed by a single-use token and carries a createdAt
 * timestamp. Snapshots expire after UNDO_TTL_MINUTES (15 minutes, until
 * restart) and are purged on read/register, so they persist well beyond the
 * 5-second flash cookie — long enough to reach the persistent Recently
 * deleted page. The store is process-local: a restart voids every pending
 * undo, so user-facing copy caveats the window as "until restart".
 * Consumers register a snapshot before performing a destructive action, then
 * point the undo flash action at POST /undo/:token. The restore handler takes
 * the snapshot (consuming it) and performs the inverse operation.
 */

import type { RemovedTorrent } from "./downloads/qbittorrent";
import type { DownloadClientRow } from "./downloads/types";
import type { CustomFormat } from "./releases/types";
import type { IndexerRow } from "./indexers/types";
import type { RootFolderRow } from "./library/repository";
import type { LibraryModule } from "./libraries";
import type { RemovedRows } from "./removed-rows";

export const UNDO_TTL_MINUTES = 15;
export const UNDO_TTL_MS = UNDO_TTL_MINUTES * 60 * 1000;

export interface UndoItemPayload {
  readonly kind: "item";
  readonly module: LibraryModule;
  readonly title: string;
  readonly removed: RemovedRows;
}

export interface UndoIndexerPayload {
  readonly kind: "indexer";
  readonly indexer: IndexerRow;
}

export interface UndoDownloadClientPayload {
  readonly kind: "downloadClient";
  readonly client: DownloadClientRow;
}

export interface UndoQualityProfilePayload {
  readonly kind: "qualityProfile";
  readonly name: string;
  /** The profile with its format scores, and the items that used it. */
  readonly removed: RemovedRows;
}

export interface UndoCustomFormatPayload {
  readonly kind: "customFormat";
  readonly format: CustomFormat;
}

export interface UndoRootFolderPayload {
  readonly kind: "rootFolder";
  readonly folder: RootFolderRow;
}

export interface UndoMonitorPayload {
  readonly kind: "monitor";
  readonly module: LibraryModule | "both";
  /** item id => previous monitor state (true = monitored). */
  readonly previous: ReadonlyMap<number, boolean>;
}

export interface UndoBlocklistEntry {
  readonly itemId: number | null;
  readonly releaseTitle: string;
  readonly indexerId: number | null;
  readonly reason: string;
}

export interface UndoBlocklistPayload {
  readonly kind: "blocklist";
  readonly entries: readonly UndoBlocklistEntry[];
}

export interface UndoDownloadPayload {
  readonly kind: "download";
  readonly downloadId: number;
  readonly releaseTitle: string;
  /** The download status before the mutating action. */
  readonly previousStatus: string;
  /** What changed: "removed" | "paused" | "resumed" | "retried". */
  readonly action: "removed" | "paused" | "resumed" | "retried";
  /** The torrent a removal took out of the client. */
  readonly torrent?: RemovedTorrent | null;
}

export type UndoSnapshot =
  | UndoItemPayload
  | UndoIndexerPayload
  | UndoDownloadClientPayload
  | UndoQualityProfilePayload
  | UndoCustomFormatPayload
  | UndoRootFolderPayload
  | UndoMonitorPayload
  | UndoBlocklistPayload
  | UndoDownloadPayload;

interface StoredSnapshot {
  readonly snapshot: UndoSnapshot;
  readonly createdAt: number;
}

const store = new Map<string, StoredSnapshot>();

function isExpired(stored: StoredSnapshot, now: number): boolean {
  return now - stored.createdAt > UNDO_TTL_MS;
}

function purgeExpired(): void {
  const now = Date.now();
  for (const [token, stored] of store) {
    if (isExpired(stored, now)) {
      store.delete(token);
    }
  }
}

export function registerSnapshot(snapshot: UndoSnapshot): string {
  purgeExpired();
  const token = crypto.randomUUID();
  store.set(token, { snapshot, createdAt: Date.now() });
  return token;
}

export function takeSnapshot(token: string): UndoSnapshot | undefined {
  purgeExpired();
  const stored = store.get(token);
  if (stored === undefined) {
    return undefined;
  }
  store.delete(token);
  return stored.snapshot;
}

export function purgeSnapshot(token: string): void {
  store.delete(token);
}

export function snapshotCount(): number {
  purgeExpired();
  return store.size;
}

/** Test seam: backdate a snapshot's createdAt to simulate expiry. */
export function setSnapshotCreatedAtForTests(token: string, createdAt: number): boolean {
  const stored = store.get(token);
  if (stored === undefined) {
    return false;
  }
  store.set(token, { ...stored, createdAt });
  return true;
}

export interface UndoListingEntry {
  readonly token: string;
  readonly kind: string;
  readonly title: string;
  readonly action: string | undefined;
  readonly createdAt: number;
  readonly ageMs: number;
  readonly remainingMs: number;
}

function snapshotTitle(snapshot: UndoSnapshot): string {
  switch (snapshot.kind) {
    case "item": {
      return snapshot.title;
    }
    case "indexer": {
      return snapshot.indexer.name;
    }
    case "downloadClient": {
      return snapshot.client.name;
    }
    case "qualityProfile": {
      return snapshot.name;
    }
    case "customFormat": {
      return snapshot.format.name;
    }
    case "rootFolder": {
      return snapshot.folder.path;
    }
    case "monitor": {
      return `${snapshot.module} monitoring`;
    }
    case "blocklist": {
      if (snapshot.entries.length === 1) {
        const [first] = snapshot.entries;
        return first === undefined ? "Blocklist entry" : first.releaseTitle;
      }
      return `${snapshot.entries.length} blocklist entr${snapshot.entries.length === 1 ? "y" : "ies"}`;
    }
    case "download": {
      return snapshot.releaseTitle;
    }
    default: {
      return "Unknown";
    }
  }
}

export function listSnapshots(): UndoListingEntry[] {
  purgeExpired();
  const now = Date.now();
  return [...store.entries()].map(([token, stored]) => {
    const { snapshot } = stored;
    const ageMs = now - stored.createdAt;
    return {
      token,
      kind: snapshot.kind,
      title: snapshotTitle(snapshot),
      action: snapshot.kind === "download" ? snapshot.action : undefined,
      createdAt: stored.createdAt,
      ageMs,
      remainingMs: Math.max(0, UNDO_TTL_MS - ageMs),
    };
  });
}
