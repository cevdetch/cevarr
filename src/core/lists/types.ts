import type { LibraryModule } from "../libraries";

/** Supported remote list sources (Step 1: public TMDB lists and collections). */
export type ListSource = "tmdb_list" | "tmdb_collection";

export const LIST_SOURCE_LABELS: Readonly<Record<ListSource, string>> = {
  tmdb_list: "TMDB list",
  tmdb_collection: "TMDB collection",
};

export interface ImportListRow {
  readonly id: number;
  readonly name: string;
  readonly source: ListSource;
  readonly externalId: string;
  readonly module: LibraryModule;
  readonly rootFolderId: number | null;
  readonly qualityProfileId: number | null;
  readonly monitored: boolean;
  readonly enabled: boolean;
  readonly previewedIds: readonly string[] | null;
  readonly previewedAt: string | null;
  readonly lastSyncedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SaveImportListInput {
  readonly name: string;
  readonly source: ListSource;
  readonly externalId: string;
  readonly module: LibraryModule;
  readonly rootFolderId: number | null;
  readonly qualityProfileId: number | null;
  readonly monitored: boolean;
  readonly enabled: boolean;
}

export type ListPreviewState = "add" | "in_library" | "elsewhere" | "wrong_type" | "excluded";

export interface ListPreviewEntry {
  readonly id: string;
  readonly title: string;
  readonly year: number | null;
  readonly picture: string | null;
  readonly type: "movie" | "series" | "other";
  readonly state: ListPreviewState;
  readonly note: string;
}

export interface ListPreviewCounts {
  readonly add: number;
  readonly inLibrary: number;
  readonly elsewhere: number;
  readonly wrongType: number;
  readonly excluded: number;
}

export interface ListPreview {
  readonly list: ImportListRow;
  readonly remoteName: string;
  readonly entries: readonly ListPreviewEntry[];
  readonly counts: ListPreviewCounts;
  readonly truncated: boolean;
}
