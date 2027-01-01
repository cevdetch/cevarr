export type ImportMode = "hardlink" | "copy" | "move";

export interface MediaFileRow {
  readonly id: number;
  readonly itemId: number;
  readonly path: string;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
  readonly codec: string | null;
  readonly hdr: string | null;
  readonly language: string | null;
  readonly releaseGroup: string | null;
  readonly sourceDownloadId: number | null;
  /** Null for the item's own version. */
  readonly versionId: number | null;
  readonly importedAt: string;
  /** Set by hand: only the links say which episodes it holds, never its name. */
  readonly episodesByHand: boolean;
}

export interface ImportedFile {
  readonly mediaFileId: number;
  readonly path: string;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
  readonly episodeIds: readonly number[];
}

export interface ImportResult {
  readonly downloadId: number;
  readonly itemId: number;
  readonly module: string;
  readonly mode: ImportMode;
  readonly files: readonly ImportedFile[];
  /** Source video files the import placed from (for post-import cleanup). */
  readonly sourceFiles: readonly string[];
}

/**
 * Minimal filesystem interface used by the import executor. In production it
 * wraps node:fs; in tests it can be backed by an in-memory filesystem so
 * placement execution is testable without touching the real filesystem.
 */
export interface ImportFs {
  readonly stat: (path: string) => {
    readonly size: number;
    readonly isDirectory: () => boolean;
    readonly dev: number;
  };
  readonly copyFile: (sourcePath: string, destinationPath: string) => Promise<void>;
  readonly link: (sourcePath: string, destinationPath: string) => void;
  readonly rename: (oldPath: string, newPath: string) => void;
  readonly unlink: (path: string) => void;
  readonly rm: (path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }) => void;
  readonly mkdir: (path: string, options?: { readonly recursive?: boolean }) => void;
}
