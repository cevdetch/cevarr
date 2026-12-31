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

import type { DownloadChange } from "./downloads/service";
import type { DownloadClientRow } from "./downloads/types";
import type { RootFolderRow } from "./library/repository";
import { libraryFor } from "./libraries";
import type { LibraryModule } from "./libraries";
import type { ItemEdit } from "./library/bulk-edit";
import type { RenamedTitle } from "./library/rename";
import type { RemovedRows } from "./removed-rows";

export const UNDO_TTL_MINUTES = 15;
const UNDO_TTL_MS = UNDO_TTL_MINUTES * 60 * 1000;

export interface UndoItemPayload {
  readonly kind: "item";
  readonly module: LibraryModule;
  readonly title: string;
  readonly removed: RemovedRows;
}

/** Titles deleted together. */
export interface UndoItemsPayload {
  readonly kind: "items";
  readonly module: LibraryModule;
  readonly items: readonly { readonly title: string; readonly removed: RemovedRows }[];
}

/** Titles edited together. */
export interface UndoEditPayload extends ItemEdit {
  readonly kind: "edit";
}

/** A further version of a title that had neither files nor downloads. */
export interface UndoVersionPayload {
  readonly kind: "version";
  readonly module: LibraryModule;
  /** The title with the name of the version. */
  readonly title: string;
  readonly removed: RemovedRows;
}

export interface UndoIndexerPayload {
  readonly kind: "indexer";
  readonly name: string;
  /** The indexer with its seen releases, and what else pointed at it. */
  readonly removed: RemovedRows;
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
  readonly name: string;
  /** The format with its scores. */
  readonly removed: RemovedRows;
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
  /** season id => previous monitor state. */
  readonly seasons?: ReadonlyMap<number, boolean>;
  /** Episodes that were monitored. */
  readonly episodes?: readonly number[];
  /** episode id => previous monitor state. */
  readonly previousEpisodes?: ReadonlyMap<number, boolean>;
  /** Further version id => previous monitor state. */
  readonly versions?: ReadonlyMap<number, boolean>;
  /** Where to return to, when not the library. */
  readonly backHref?: string;
}

export interface UndoBlocklistEntry {
  readonly itemId: number | null;
  readonly releaseTitle: string;
  readonly indexerId: number | null;
  readonly reason: string;
  readonly infoHash?: string;
  readonly createdAt?: string;
}

export interface UndoBlocklistPayload {
  readonly kind: "blocklist";
  readonly entries: readonly UndoBlocklistEntry[];
}

export interface UndoDownloadPayload extends DownloadChange {
  readonly kind: "download";
  readonly releaseTitle: string;
  /** The block the removal added; undoing the removal lifts it. */
  readonly blocked?: { readonly id: number; readonly createdAt: string };
}

/** An indexer or download client switched on or off. */
export interface UndoEnabledPayload {
  readonly kind: "enabled";
  readonly target: "indexer" | "downloadClient";
  readonly id: number;
  /** Name and address tell the row apart, since a row id can be used again. */
  readonly name: string;
  readonly url: string;
  /** Whether it was enabled before the change. */
  readonly before: boolean;
}

/** The episodes of a file as set by hand. */
export interface UndoFileLinkPayload {
  readonly kind: "fileLink";
  /** The file's path inside its folder. */
  readonly title: string;
  readonly itemId: number;
  readonly mediaFileId: number;
  /** Path, size and import time tell the file apart, since a row id can be used again. */
  readonly path: string;
  readonly size: number;
  readonly importedAt: string;
  /** The links to restore. */
  readonly before: readonly number[];
  readonly after: readonly number[];
  readonly beforeByHand: boolean;
}

/** A series moved to another library with its files. */
export interface UndoMovePayload {
  readonly kind: "move";
  readonly title: string;
  readonly itemId: number;
  /** Tells the series apart, since a row id can be used again. */
  readonly providerId: string;
  readonly from: LibraryModule;
  readonly to: LibraryModule;
  readonly rootFolderId: number | null;
  readonly qualityProfileId: number | null;
  /** The profiles of the further versions, by version. */
  readonly versionProfiles: ReadonlyMap<number, number | null>;
  /** Where each moved file was, by the path it has now. */
  readonly places: ReadonlyMap<string, string>;
}

/** Files that got the names an import would give them. */
export interface UndoRenamePayload {
  readonly kind: "rename";
  readonly module: LibraryModule;
  readonly titles: readonly RenamedTitle[];
  /** Where to return when undoing a selection spanning more than one library. */
  readonly backHref?: string;
  /** How to count titles when a selection spans more than one library. */
  readonly label?: { readonly noun: string; readonly pluralNoun: string };
}

export type UndoSnapshot =
  | UndoItemPayload
  | UndoItemsPayload
  | UndoEditPayload
  | UndoVersionPayload
  | UndoIndexerPayload
  | UndoDownloadClientPayload
  | UndoQualityProfilePayload
  | UndoCustomFormatPayload
  | UndoRootFolderPayload
  | UndoMonitorPayload
  | UndoBlocklistPayload
  | UndoDownloadPayload
  | UndoFileLinkPayload
  | UndoMovePayload
  | UndoRenamePayload
  | UndoEnabledPayload;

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

/** What can still be undone. */
export function pendingSnapshots(): readonly UndoSnapshot[] {
  purgeExpired();
  return [...store.values()].map(({ snapshot }) => snapshot);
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

function blocklistTitle(entries: readonly { readonly releaseTitle: string }[]): string {
  const [first] = entries;
  return first !== undefined && entries.length === 1 ? first.releaseTitle : `${entries.length} blocked releases`;
}

type GroupSnapshot = UndoItemsPayload | UndoEditPayload | UndoRenamePayload;

const GROUP_KINDS: ReadonlySet<string> = new Set(["items", "edit", "rename"]);

function isGroup(snapshot: UndoSnapshot): snapshot is GroupSnapshot {
  return GROUP_KINDS.has(snapshot.kind);
}

function groupSize(snapshot: GroupSnapshot): number {
  if (snapshot.kind === "items") {
    return snapshot.items.length;
  }
  return snapshot.kind === "edit" ? snapshot.before.length : snapshot.titles.length;
}

/** Titles changed together, by how many they were. */
function groupTitle(snapshot: GroupSnapshot): string {
  const { noun, pluralNoun } =
    snapshot.kind === "rename" && snapshot.label !== undefined ? snapshot.label : libraryFor(snapshot.module);
  if (snapshot.kind === "rename" && snapshot.titles.length === 1) {
    return snapshot.titles[0]?.title ?? "";
  }
  const count = groupSize(snapshot);
  return `${String(count)} ${count === 1 ? noun : pluralNoun}`;
}

function snapshotTitle(snapshot: Exclude<UndoSnapshot, GroupSnapshot>): string {
  switch (snapshot.kind) {
    case "item":
    case "version":
    case "fileLink":
    case "move": {
      return snapshot.title;
    }
    case "indexer":
    case "enabled":
    case "qualityProfile":
    case "customFormat": {
      return snapshot.name;
    }
    case "downloadClient": {
      return snapshot.client.name;
    }
    case "rootFolder": {
      return snapshot.folder.path;
    }
    case "monitor": {
      return `${snapshot.module} monitoring`;
    }
    case "blocklist": {
      return blocklistTitle(snapshot.entries);
    }
    case "download": {
      return snapshot.releaseTitle;
    }
    default: {
      return "Unknown";
    }
  }
}

/** The changes that can still be undone, leaving out those `isOvertaken` rejects. */
export function listSnapshots(isOvertaken: (snapshot: UndoSnapshot) => boolean = () => false): UndoListingEntry[] {
  purgeExpired();
  const now = Date.now();
  const current = [...store.entries()].filter(([, stored]) => !isOvertaken(stored.snapshot));
  return current.map(([token, stored]) => {
    const { snapshot } = stored;
    const ageMs = now - stored.createdAt;
    return {
      token,
      kind: snapshot.kind,
      title: isGroup(snapshot) ? groupTitle(snapshot) : snapshotTitle(snapshot),
      action: snapshot.kind === "download" ? snapshot.action : undefined,
      createdAt: stored.createdAt,
      ageMs,
      remainingMs: Math.max(0, UNDO_TTL_MS - ageMs),
    };
  });
}
