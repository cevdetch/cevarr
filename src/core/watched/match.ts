import { isBelow, withoutSlash } from "../media-servers/paths";
import type { WatchedMediaItem } from "../media-servers/types";

export interface LocalMediaFile {
  readonly id: number;
  readonly itemId: number;
  readonly path: string;
  readonly size: number;
}

export interface FileWatchState {
  readonly played: boolean;
  readonly inProgress: boolean;
  readonly lastPlayedMs: number | null;
}

export interface LocalFileIndex {
  readonly byExactPath: ReadonlyMap<string, LocalMediaFile>;
  readonly byRelPath: ReadonlyMap<string, readonly LocalMediaFile[]>;
}

export interface AccountFileMatches {
  readonly states: ReadonlyMap<number, FileWatchState>;
  readonly ambiguousFileIds: ReadonlySet<number>;
}

function relativeToCevarrRoots(filePath: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (isBelow(root, filePath) && (best === null || root.length > best.length)) {
      best = root;
    }
  }
  return best === null ? null : filePath.slice(best.length + 1);
}

/** Builds exact-path and root-relative lookup maps over Cevarr's local video files. */
export function buildLocalFileIndex(files: readonly LocalMediaFile[], rootFolders: readonly string[]): LocalFileIndex {
  const roots = rootFolders.map((folder) => withoutSlash(folder)).filter((folder) => folder !== "");
  const byExactPath = new Map<string, LocalMediaFile>();
  const byRelPath = new Map<string, LocalMediaFile[]>();

  for (const file of files) {
    const normalized = withoutSlash(file.path);
    byExactPath.set(normalized, file);
    const relPath = relativeToCevarrRoots(normalized, roots);
    if (relPath !== null) {
      const list = byRelPath.get(relPath);
      if (list === undefined) {
        byRelPath.set(relPath, [file]);
      } else {
        list.push(file);
      }
    }
  }

  return { byExactPath, byRelPath };
}

function resolveFile(
  index: LocalFileIndex,
  item: WatchedMediaItem,
): { readonly file: LocalMediaFile; readonly viaRel: boolean } | null {
  const exact = index.byExactPath.get(item.path);
  if (exact !== undefined) {
    return { file: exact, viaRel: false };
  }
  if (item.relPath === null) {
    return null;
  }
  const matches = index.byRelPath.get(item.relPath);
  if (matches?.length !== 1 || matches[0] === undefined) {
    return null;
  }
  return { file: matches[0], viaRel: true };
}

function sameWatchState(left: FileWatchState, right: FileWatchState): boolean {
  return (
    left.played === right.played && left.inProgress === right.inProgress && left.lastPlayedMs === right.lastPlayedMs
  );
}

function toState(item: WatchedMediaItem & { readonly played: boolean }): FileWatchState {
  const parsed = item.lastPlayedAt === null ? Number.NaN : Date.parse(item.lastPlayedAt);
  return {
    played: item.played,
    inProgress: item.inProgress,
    lastPlayedMs: Number.isFinite(parsed) && parsed > 0 ? parsed : null,
  };
}

function recordExact(
  fileId: number,
  item: WatchedMediaItem,
  exact: { readonly matched: Map<number, FileWatchState>; readonly ambiguous: Set<number> },
): void {
  if (exact.ambiguous.has(fileId)) {
    return;
  }
  if (item.played === null) {
    exact.matched.delete(fileId);
    exact.ambiguous.add(fileId);
    return;
  }
  const state = toState({ ...item, played: item.played });
  const existing = exact.matched.get(fileId);
  if (existing === undefined) {
    exact.matched.set(fileId, state);
  } else if (!sameWatchState(existing, state)) {
    exact.matched.delete(fileId);
    exact.ambiguous.add(fileId);
  }
}

function recordRelative(
  fileId: number,
  item: WatchedMediaItem,
  relative: {
    readonly matched: Map<number, { readonly state: FileWatchState; readonly sourcePath: string }>;
    readonly ambiguous: Set<number>;
  },
): void {
  if (relative.ambiguous.has(fileId)) {
    return;
  }
  if (item.played === null) {
    relative.matched.delete(fileId);
    relative.ambiguous.add(fileId);
    return;
  }
  const state = toState({ ...item, played: item.played });
  const existing = relative.matched.get(fileId);
  if (existing === undefined) {
    relative.matched.set(fileId, { state, sourcePath: item.path });
  } else if (existing.sourcePath !== item.path || !sameWatchState(existing.state, state)) {
    relative.matched.delete(fileId);
    relative.ambiguous.add(fileId);
  }
}

/**
 * Maps one account's server items onto Cevarr media file IDs.
 * Exact paths always beat relative fallbacks regardless of response order.
 * Any file with missing UserData or conflicting/ambiguous matches is flagged ambiguous.
 */
export function matchAccountWatchStates(index: LocalFileIndex, items: readonly WatchedMediaItem[]): AccountFileMatches {
  const exact = { matched: new Map<number, FileWatchState>(), ambiguous: new Set<number>() };
  const relative = {
    matched: new Map<number, { readonly state: FileWatchState; readonly sourcePath: string }>(),
    ambiguous: new Set<number>(),
  };

  for (const item of items) {
    const resolved = resolveFile(index, item);
    if (resolved === null) {
      continue;
    }
    if (resolved.viaRel) {
      recordRelative(resolved.file.id, item, relative);
    } else {
      recordExact(resolved.file.id, item, exact);
    }
  }

  const states = new Map<number, FileWatchState>(exact.matched);
  const ambiguousFileIds = new Set<number>(exact.ambiguous);
  for (const fileId of relative.ambiguous) {
    if (!exact.matched.has(fileId)) {
      ambiguousFileIds.add(fileId);
    }
  }
  for (const [fileId, { state }] of relative.matched) {
    if (!exact.matched.has(fileId) && !exact.ambiguous.has(fileId)) {
      states.set(fileId, state);
    }
  }
  return { states, ambiguousFileIds };
}
