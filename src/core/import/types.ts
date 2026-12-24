import type { ParsedRelease } from "../releases/types";

export type ImportMode = "hardlink" | "copy" | "move";

export interface ImportOptions {
  readonly downloadId: number;
  readonly sourcePath: string;
  readonly mode?: ImportMode;
}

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

export interface ImportFileCandidate {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly parsed: ParsedRelease;
  readonly season: number | null;
  readonly episode: number | null;
}
