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

function toState(item: WatchedMediaItem): FileWatchState {
  const parsed = item.lastPlayedAt === null ? Number.NaN : Date.parse(item.lastPlayedAt);
  return {
    played: item.played,
    inProgress: item.inProgress,
    lastPlayedMs: Number.isFinite(parsed) ? parsed : null,
  };
}

export interface AccountFileMatches {
  readonly states: ReadonlyMap<number, FileWatchState>;
  readonly ambiguousFileIds: ReadonlySet<number>;
}

/**
 * Maps one account's server items onto Cevarr media file IDs.
 * Any file that cannot be matched unambiguously (or has conflicting duplicates) is left out.
 */
export function matchAccountWatchStates(index: LocalFileIndex, items: readonly WatchedMediaItem[]): AccountFileMatches {
  interface Candidate {
    readonly state: FileWatchState;
    readonly sourcePath: string;
    readonly viaRel: boolean;
  }
  const matched = new Map<number, Candidate>();
  const ambiguous = new Set<number>();

  for (const item of items) {
    const resolved = resolveFile(index, item);
    if (resolved === null) {
      continue;
    }
    const fileId = resolved.file.id;
    if (ambiguous.has(fileId)) {
      continue;
    }
    const state = toState(item);
    const existing = matched.get(fileId);
    if (existing === undefined) {
      matched.set(fileId, { state, sourcePath: item.path, viaRel: resolved.viaRel });
      continue;
    }
    // Exact path wins over a relative match; two different relative paths or conflicting states are ambiguous.
    if (existing.viaRel && !resolved.viaRel) {
      matched.set(fileId, { state, sourcePath: item.path, viaRel: false });
      continue;
    }
    if (!existing.viaRel && resolved.viaRel) {
      continue;
    }
    const sameState =
      existing.sourcePath === item.path &&
      existing.state.played === state.played &&
      existing.state.inProgress === state.inProgress &&
      existing.state.lastPlayedMs === state.lastPlayedMs;
    if (!sameState) {
      matched.delete(fileId);
      ambiguous.add(fileId);
    }
  }

  return {
    states: new Map([...matched.entries()].map(([fileId, { state }]) => [fileId, state])),
    ambiguousFileIds: ambiguous,
  };
}
