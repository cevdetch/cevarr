import type { Database } from "bun:sqlite";
import { libraryFor } from "../libraries";
import { elsewhereReason, itemElsewhere } from "../library/elsewhere";
import { createLibraryRepository } from "../library/repository";
import { posterHref } from "../metadata/posters";
import { TmdbError } from "../metadata/types";
import type { MetadataProvider, TmdbListEntry, TmdbListResult } from "../metadata/types";
import type { SettingsService } from "../settings";
import { isListExcluded } from "./exclusions";
import { createImportListRepository } from "./repository";
import { fetchTraktList, hasTraktClientId, TRAKT_CLIENT_ID_KEY, TraktError } from "./trakt";
import type { TraktFetch } from "./trakt";
import { isTraktSource } from "./types";
import type { ImportListRow, ListPreview, ListPreviewCounts, ListPreviewEntry } from "./types";

export type PreviewOutcome =
  | { readonly ok: true; readonly preview: ListPreview }
  | { readonly ok: false; readonly reason: string };

export function supportsTmdbLists(module: ImportListRow["module"]): boolean {
  const { itemType } = libraryFor(module);
  return itemType === "movie" || itemType === "series";
}

export function classifyEntry(options: {
  readonly db: Readonly<Database>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly list: ImportListRow;
  readonly entry: TmdbListEntry;
}): ListPreviewEntry {
  const { db, library, list, entry } = options;
  const { itemType } = libraryFor(list.module);
  const picture = posterHref(entry.posterPath ?? "", "w92");
  if (entry.type !== itemType) {
    const kindWord = entry.type === "series" ? "a series" : "a movie";
    return {
      id: entry.id,
      title: entry.title,
      year: entry.year,
      picture,
      type: entry.type,
      state: "wrong_type",
      note:
        entry.type === "other"
          ? "Not a movie or series."
          : `This is ${kindWord}, not a ${libraryFor(list.module).noun}.`,
    };
  }
  const existing = library.findItemByProvider("tmdb", entry.id, itemType);
  if (existing?.module === list.module) {
    return {
      id: entry.id,
      title: entry.title,
      year: entry.year,
      picture,
      type: entry.type,
      state: "in_library",
      note: `Already in ${libraryFor(list.module).longLabel}.`,
    };
  }
  const elsewhere = itemElsewhere(library, list.module, entry.id);
  if (elsewhere !== null) {
    return {
      id: entry.id,
      title: entry.title,
      year: entry.year,
      picture,
      type: entry.type,
      state: "elsewhere",
      note: elsewhereReason(elsewhere, itemType === "movie" ? "movie" : "series").replaceAll('"', ""),
    };
  }
  if (isListExcluded(db, { provider: "tmdb", providerId: entry.id, type: itemType })) {
    return {
      id: entry.id,
      title: entry.title,
      year: entry.year,
      picture,
      type: entry.type,
      state: "excluded",
      note: "Previously deleted from Cevarr; will not be added again.",
    };
  }
  return {
    id: entry.id,
    title: entry.title,
    year: entry.year,
    picture,
    type: entry.type,
    state: "add",
    note: `Would be added to ${libraryFor(list.module).longLabel}.`,
  };
}

function summarize(entries: readonly ListPreviewEntry[]): ListPreviewCounts {
  let add = 0;
  let inLibrary = 0;
  let elsewhere = 0;
  let wrongType = 0;
  let excluded = 0;
  for (const entry of entries) {
    switch (entry.state) {
      case "add": {
        add += 1;
        break;
      }
      case "in_library": {
        inLibrary += 1;
        break;
      }
      case "elsewhere": {
        elsewhere += 1;
        break;
      }
      case "wrong_type": {
        wrongType += 1;
        break;
      }
      case "excluded": {
        excluded += 1;
        break;
      }
      default: {
        break;
      }
    }
  }
  return { add, inLibrary, elsewhere, wrongType, excluded };
}

export function readableListError(error: unknown): string {
  if (error instanceof TraktError) {
    if (error.isInvalidKey) {
      return "Trakt rejected the Client ID. Check Settings → Lists.";
    }
    if (error.status === 401) {
      return "That Trakt list or watchlist is private. Cevarr can only read public Trakt lists.";
    }
    if (error.status === 404) {
      return "That Trakt list or watchlist was not found (or is private).";
    }
    return `Trakt could not be read (${String(error.status)}). Nothing was changed.`;
  }
  if (error instanceof TmdbError) {
    if (error.isInvalidKey) {
      return "TMDB refused the API key. Check Settings → Metadata.";
    }
    if (error.status === 404) {
      return "That TMDB list or collection was not found (or is private).";
    }
    return `TMDB could not be read (${String(error.status)}). Nothing was changed.`;
  }
  return "The list source could not be reached. Nothing was changed.";
}

export function missingSourceKeyReason(settings: SettingsService, list: ImportListRow): string | null {
  if (isTraktSource(list.source)) {
    return hasTraktClientId(settings) ? null : "Add a Trakt Client ID under Settings → Lists first.";
  }
  return (settings.getSecret("metadata.tmdbApiKey") ?? "") === ""
    ? "Add a TMDB API key under Settings → Metadata first."
    : null;
}

export async function fetchRemoteList(options: {
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly list: ImportListRow;
  readonly traktFetch?: TraktFetch;
}): Promise<TmdbListResult> {
  const { settings, metadata, list, traktFetch } = options;
  if (isTraktSource(list.source)) {
    const clientId = settings.getSecret(TRAKT_CLIENT_ID_KEY) ?? "";
    const { itemType } = libraryFor(list.module);
    const result = await fetchTraktList({
      clientId,
      source: list.source,
      externalId: list.externalId,
      itemType: itemType === "movie" ? "movie" : "series",
      fetch: traktFetch,
    });
    return result;
  }
  if (list.source === "tmdb_collection") {
    const result = await metadata.getCollection(list.externalId);
    return result;
  }
  const result = await metadata.getList(list.externalId);
  return result;
}

/** Reads a configured list live, classifies each entry, and saves preview IDs without adding anything. */
export async function previewImportList(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly list: ImportListRow;
  readonly traktFetch?: TraktFetch;
}): Promise<PreviewOutcome> {
  const { db, settings, metadata, list, traktFetch } = options;
  if (!supportsTmdbLists(list.module)) {
    return { ok: false, reason: "Lists only support movie and series libraries." };
  }
  const missingKey = missingSourceKeyReason(settings, list);
  if (missingKey !== null) {
    return { ok: false, reason: missingKey };
  }
  let remote: TmdbListResult;
  try {
    remote = await fetchRemoteList({ settings, metadata, list, traktFetch });
  } catch (error) {
    return { ok: false, reason: readableListError(error) };
  }
  if (remote.entries.length === 0) {
    return { ok: false, reason: "That list is empty. Nothing was changed." };
  }
  const repo = createImportListRepository(db);
  const current = repo.findById(list.id);
  if (
    current === null ||
    current.source !== list.source ||
    current.externalId !== list.externalId ||
    current.module !== list.module
  ) {
    return { ok: false, reason: "This list changed while previewing. Nothing was changed." };
  }
  const library = createLibraryRepository(db);
  const entries = remote.entries.map((entry) => classifyEntry({ db, library, list: current, entry }));
  const counts = summarize(entries);
  const addIds = entries.filter((entry) => entry.state === "add").map((entry) => entry.id);
  const now = new Date().toISOString();
  repo.savePreview(current.id, addIds, now);
  return {
    ok: true,
    preview: {
      list: { ...current, previewedIds: addIds, previewedAt: now },
      remoteName: remote.name,
      entries,
      counts,
      truncated: remote.truncated,
    },
  };
}
