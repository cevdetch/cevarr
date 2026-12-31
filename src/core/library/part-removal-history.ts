import type { Database } from "bun:sqlite";
import type { PlacementPlan } from "../import/planner";
import type { LibraryRepository } from "./repository";

export interface FilesDeletedData {
  readonly episodes: readonly number[];
  readonly downloadIds: readonly number[];
  readonly recycledId: number | null;
  readonly priorEpisodes: Readonly<Record<string, boolean>>;
  readonly priorSeasons: Readonly<Record<string, boolean>>;
  readonly priorItemMonitor?: boolean | undefined;
  readonly priorVersions: Readonly<Record<string, boolean>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIntegerList(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is number => typeof entry === "number" && Number.isInteger(entry))
    : [];
}

function readBooleanMap(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
  );
}

/** Parses the JSON payload of a `files_deleted` history entry without unsafe casts. */
export function parseFilesDeletedData(raw: string): FilesDeletedData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  return {
    episodes: readIntegerList(parsed.episodes),
    downloadIds: readIntegerList(parsed.downloadIds),
    recycledId: typeof parsed.recycledId === "number" ? parsed.recycledId : null,
    priorEpisodes: readBooleanMap(parsed.priorEpisodes),
    priorSeasons: readBooleanMap(parsed.priorSeasons),
    priorItemMonitor: typeof parsed.priorItemMonitor === "boolean" ? parsed.priorItemMonitor : undefined,
    priorVersions: readBooleanMap(parsed.priorVersions),
  };
}

/** Episodes whose files were removed for a broader running download that stayed in flight (Rule 12). */
export function skippedDeletedEpisodes(db: Database, itemId: number, downloadId: number): ReadonlySet<number> {
  const rows = db
    .query<{ data: string }, [number]>("SELECT data FROM history WHERE item_id = ? AND event_type = 'files_deleted'")
    .all(itemId);
  const skipped = new Set<number>();
  for (const { data } of rows) {
    const parsed = parseFilesDeletedData(data);
    if (parsed?.downloadIds.includes(downloadId) === true) {
      for (const epId of parsed.episodes) {
        skipped.add(epId);
      }
    }
  }
  return skipped;
}

/** Drops placements belonging only to deleted unmonitored episodes for a broader running download (Rule 12). */
export function withoutSkippedEpisodes(options: {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloadId: number;
  readonly itemId: number;
  readonly planned: PlacementPlan;
}): PlacementPlan {
  const { db, library, downloadId, itemId, planned } = options;
  const skipped = skippedDeletedEpisodes(db, itemId, downloadId);
  if (skipped.size === 0) {
    return planned;
  }
  const monitored = new Map(library.findEpisodesBySeries(itemId).map((ep) => [ep.id, ep.monitored]));
  const placements = planned.placements.filter(
    (placement) =>
      placement.episodeIds.length === 0 ||
      placement.episodeIds.some((epId) => !skipped.has(epId) || monitored.get(epId) === true),
  );
  return { ...planned, placements };
}
