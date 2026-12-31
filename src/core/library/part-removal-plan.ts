import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import type { DownloadRepository } from "../downloads/types";
import type { PlacementPlan } from "../import/planner";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { coveredEpisodes, fileEpisodes, IN_FLIGHT_STATUSES, loadSeries } from "../releases/wanted";
import type { Series } from "../releases/wanted";
import type { SettingsService } from "../settings";
import { recycleDays } from "./recycle";
import type { EpisodeRow, ItemRow, LibraryRepository, SeasonRow } from "./repository";
import { createVersionsRepository } from "./versions";

export type PartRemovalScope =
  | { readonly kind: "season"; readonly seasonId: number }
  | { readonly kind: "episode"; readonly episodeId: number }
  | { readonly kind: "item" };

export interface PlannedFile {
  readonly id: number;
  readonly path: string;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
  readonly versionId: number | null;
  readonly versionName: string | null;
  readonly episodeIds: readonly number[];
  readonly episodeLabel: string;
  readonly sourceDownloadId: number | null;
  readonly exists: boolean;
}

export interface PlannedDownload {
  readonly id: number;
  readonly releaseTitle: string;
  readonly status: string;
  readonly action: "remove" | "cancel" | "keep";
  readonly reason: string;
  readonly heldItems: readonly string[];
  readonly clientName: string;
  readonly clientEnabled: boolean;
}

export interface PartRemovalPlan {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly itemTitle: string;
  readonly scope: PartRemovalScope;
  readonly availableFiles: readonly PlannedFile[];
  readonly files: readonly PlannedFile[];
  readonly totalBytes: number;
  readonly downloadsToRemove: readonly PlannedDownload[];
  readonly downloadsToKeep: readonly PlannedDownload[];
  readonly episodesToUnmonitor: readonly number[];
  readonly seasonsToUnmonitor: readonly number[];
  readonly recycleDays: number;
  readonly signature: string;
}

export interface PlanPartRemovalDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly downloads: Pick<DownloadRepository, "findDownload" | "listDownloadsByItem" | "findDownloadClient">;
  readonly settings: SettingsService;
}

export interface PlanPartRemovalInput {
  readonly module: LibraryModule;
  readonly itemId: number;
  readonly scope: PartRemovalScope;
  /** When omitted, all available files for the scope are ticked. */
  readonly selectedFileIds?: readonly number[];
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function episodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${twoDigits(seasonNumber)}E${twoDigits(episodeNumber)}`;
}

function formatEpisodeLabel(
  episodeIds: readonly number[],
  episodesById: ReadonlyMap<number, EpisodeRow>,
  seasonNumbers: ReadonlyMap<number, number>,
): string {
  const ordered = episodeIds
    .flatMap((id) => {
      const ep = episodesById.get(id);
      const season = ep === undefined ? undefined : seasonNumbers.get(ep.seasonId);
      return ep === undefined || season === undefined ? [] : [{ season, number: ep.episodeNumber }];
    })
    .toSorted((left, right) => left.season - right.season || left.number - right.number);
  const [first] = ordered;
  if (first === undefined) {
    return "";
  }
  const last = ordered.at(-1) ?? first;
  if (ordered.length === 1) {
    return episodeCode(first.season, first.number);
  }
  const sameSeason = ordered.every(({ season }) => season === first.season);
  const consecutive = sameSeason && ordered.every((entry, index) => entry.number === first.number + index);
  if (consecutive) {
    return `${episodeCode(first.season, first.number)}–E${twoDigits(last.number)}`;
  }
  return ordered.map(({ season, number }) => episodeCode(season, number)).join(", ");
}

function fileExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}

function toPlannedFile(
  file: MediaFileRow,
  series: Series | null,
  maps: {
    readonly mediaFiles: ReturnType<typeof createMediaFilesRepository>;
    readonly versionNames: ReadonlyMap<number, string>;
    readonly episodesById: ReadonlyMap<number, EpisodeRow>;
    readonly seasonNumbers: ReadonlyMap<number, number>;
  },
): PlannedFile {
  const episodeIds =
    series === null ? [] : fileEpisodes({ ...file, episodeIds: maps.mediaFiles.findEpisodeIds(file.id) }, series);
  return {
    id: file.id,
    path: file.path,
    relativePath: file.relativePath,
    size: file.size,
    quality: file.quality,
    versionId: file.versionId,
    versionName: file.versionId === null ? null : (maps.versionNames.get(file.versionId) ?? null),
    episodeIds,
    episodeLabel: formatEpisodeLabel(episodeIds, maps.episodesById, maps.seasonNumbers),
    sourceDownloadId: file.sourceDownloadId,
    exists: fileExists(file.path),
  };
}

function filesInScope(
  all: readonly PlannedFile[],
  scope: PartRemovalScope,
  episodes: readonly EpisodeRow[],
): PlannedFile[] {
  if (scope.kind === "item") {
    return [...all];
  }
  if (scope.kind === "episode") {
    return all.filter((file) => file.episodeIds.includes(scope.episodeId));
  }
  const seasonEpisodeIds = new Set(episodes.filter((ep) => ep.seasonId === scope.seasonId).map((ep) => ep.id));
  return all.filter((file) => file.episodeIds.some((epId) => seasonEpisodeIds.has(epId)));
}

function comparePlannedFiles(left: PlannedFile, right: PlannedFile): number {
  const leftVersion = left.versionName ?? "";
  const rightVersion = right.versionName ?? "";
  if (leftVersion !== rightVersion) {
    return leftVersion.localeCompare(rightVersion);
  }
  return left.episodeLabel.localeCompare(right.episodeLabel) || left.relativePath.localeCompare(right.relativePath);
}

function unmonitorTargets(options: {
  readonly scope: PartRemovalScope;
  readonly allFiles: readonly PlannedFile[];
  readonly selectedIds: ReadonlySet<number>;
  readonly episodes: readonly EpisodeRow[];
  readonly seasons: readonly SeasonRow[];
}): { readonly episodesToUnmonitor: readonly number[]; readonly seasonsToUnmonitor: readonly number[] } {
  const { scope, allFiles, selectedIds, episodes, seasons } = options;
  const removed = allFiles.filter((file) => selectedIds.has(file.id));
  const kept = allFiles.filter((file) => !selectedIds.has(file.id));
  const keptEpisodeIds = new Set(kept.flatMap((file) => file.episodeIds));
  const removedEpisodeIds = new Set(removed.flatMap((file) => file.episodeIds));
  const episodesToTurnOff = new Set([...removedEpisodeIds].filter((epId) => !keptEpisodeIds.has(epId)));

  // Deleting all files of a season also switches off that season and any remaining episodes in it.
  if (scope.kind === "season") {
    const seasonEpisodeIds = episodes.filter((ep) => ep.seasonId === scope.seasonId).map((ep) => ep.id);
    const anyKeptInSeason = seasonEpisodeIds.some((epId) => keptEpisodeIds.has(epId));
    if (!anyKeptInSeason && removed.some((file) => file.episodeIds.some((epId) => seasonEpisodeIds.includes(epId)))) {
      for (const epId of seasonEpisodeIds) {
        episodesToTurnOff.add(epId);
      }
    }
  }

  const seasonsToTurnOff = seasons
    .filter((season) => {
      const ofSeason = episodes.filter((ep) => ep.seasonId === season.id);
      return ofSeason.length > 0 && ofSeason.every((ep) => episodesToTurnOff.has(ep.id));
    })
    .map((season) => season.id);

  return {
    episodesToUnmonitor: [...episodesToTurnOff].toSorted((a, b) => a - b),
    seasonsToUnmonitor: seasonsToTurnOff.toSorted((a, b) => a - b),
  };
}

interface EpisodeDisplayMaps {
  readonly episodesById: ReadonlyMap<number, EpisodeRow>;
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly series: Series | null;
}

function describeHeldFile(
  db: Database,
  row: { readonly id: number; readonly itemId: number; readonly relativePath: string },
  context: { readonly currentItemId: number; readonly maps: EpisodeDisplayMaps },
): string {
  if (row.itemId === context.currentItemId && context.maps.series !== null) {
    const links = createMediaFilesRepository(db).findEpisodeIds(row.id);
    const label = formatEpisodeLabel(links, context.maps.episodesById, context.maps.seasonNumbers);
    return label === "" ? row.relativePath : label;
  }
  const title = db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(row.itemId)?.title;
  return title ?? row.relativePath;
}

function planFinishedDownloads(
  deps: PlanPartRemovalDeps,
  input: {
    readonly item: ItemRow;
    readonly tickedFiles: readonly PlannedFile[];
    readonly selectedIds: ReadonlySet<number>;
    readonly maps: EpisodeDisplayMaps;
  },
): { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] } {
  const { db, downloads } = deps;
  const { item, tickedFiles, selectedIds, maps } = input;
  const sourceIds = [...new Set(tickedFiles.flatMap((file) => file.sourceDownloadId ?? []))];
  const remove: PlannedDownload[] = [];
  const keep: PlannedDownload[] = [];

  for (const downloadId of sourceIds) {
    const download = downloads.findDownload(downloadId);
    if (download === null || download.status === "deleted") {
      continue;
    }
    const client = downloads.findDownloadClient(download.downloadClientId);
    const clientName = client?.name ?? "Download client";
    const clientEnabled = client?.enabled ?? false;
    const holders = db
      .query<{ id: number; itemId: number; relativePath: string }, [number]>(
        "SELECT id, item_id AS itemId, relative_path AS relativePath FROM media_files WHERE source_download_id = ?",
      )
      .all(downloadId)
      .filter((row) => !selectedIds.has(row.id));

    if (holders.length === 0) {
      remove.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "remove",
        reason: "No kept library files came from this torrent.",
        heldItems: [],
        clientName,
        clientEnabled,
      });
    } else {
      const heldItems = [
        ...new Set(holders.map((row) => describeHeldFile(db, row, { currentItemId: item.id, maps }))),
      ].toSorted();
      keep.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "keep",
        reason: "Disk space is not free until this torrent goes.",
        heldItems,
        clientName,
        clientEnabled,
      });
    }
  }
  return { remove, keep };
}

function planInFlightDownloads(
  deps: PlanPartRemovalDeps,
  input: {
    readonly item: ItemRow;
    readonly series: Series;
    readonly episodesToUnmonitor: ReadonlySet<number>;
    readonly maps: Pick<EpisodeDisplayMaps, "episodesById" | "seasonNumbers">;
  },
): { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] } {
  const { downloads } = deps;
  const { item, series, episodesToUnmonitor, maps } = input;
  const inFlight = downloads.listDownloadsByItem(item.id).filter((row) => IN_FLIGHT_STATUSES.has(row.status));
  const remove: PlannedDownload[] = [];
  const keep: PlannedDownload[] = [];

  for (const download of inFlight) {
    const client = downloads.findDownloadClient(download.downloadClientId);
    const clientName = client?.name ?? "Download client";
    const clientEnabled = client?.enabled ?? false;
    const covered = coveredEpisodes([download], series);
    const onlyTicked =
      covered !== null && covered.size > 0 && [...covered].every((epId) => episodesToUnmonitor.has(epId));
    if (onlyTicked) {
      remove.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "cancel",
        reason: "Running download only covers the episodes being removed.",
        heldItems: [],
        clientName,
        clientEnabled,
      });
    } else if (covered === null || [...covered].some((epId) => episodesToUnmonitor.has(epId))) {
      const keptIds = covered === null ? [] : [...covered].filter((epId) => !episodesToUnmonitor.has(epId));
      const heldItems =
        covered === null
          ? ["other episodes of this series"]
          : [formatEpisodeLabel(keptIds, maps.episodesById, maps.seasonNumbers)].filter((label) => label !== "");
      keep.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "keep",
        reason: "Also covers other episodes. Its import will skip the unmonitored deleted episodes.",
        heldItems,
        clientName,
        clientEnabled,
      });
    }
  }
  return { remove, keep };
}

function planSignature(plan: Omit<PartRemovalPlan, "signature">): string {
  return Bun.hash(
    JSON.stringify({
      itemId: plan.itemId,
      module: plan.module,
      files: plan.files.map(({ id, path, size, exists }) => [id, path, size, exists]),
      remove: plan.downloadsToRemove.map(({ id, action, status }) => [id, action, status]),
      keep: plan.downloadsToKeep.map(({ id, action, status, heldItems }) => [id, action, status, heldItems]),
      episodes: plan.episodesToUnmonitor,
      seasons: plan.seasonsToUnmonitor,
      recycleDays: plan.recycleDays,
    }),
  ).toString(36);
}

/** Computes the exact removal plan shown to the admin and executed on confirmation. */
export function planPartRemoval(deps: PlanPartRemovalDeps, input: PlanPartRemovalInput): PartRemovalPlan | null {
  const { db, library, settings } = deps;
  const item = library.findItemById(input.itemId);
  if (item === null || item.module !== input.module) {
    return null;
  }
  const byEpisode = libraryFor(input.module).wantedAs === "episodes";
  const episodes = byEpisode ? library.findEpisodesBySeries(item.id) : [];
  const seasons = byEpisode ? library.findSeasonsBySeries(item.id) : [];
  const series = byEpisode ? loadSeries(library, item.id) : null;
  const episodesById = new Map(episodes.map((ep) => [ep.id, ep]));
  const seasonNumbers = new Map(seasons.map((season) => [season.id, season.seasonNumber]));
  const versionNames = new Map(
    createVersionsRepository(db)
      .ofItems([item.id])
      .map((v) => [v.id, v.name]),
  );

  const mediaFiles = createMediaFilesRepository(db);
  const allFiles = mediaFiles
    .findMediaFilesByItem(item.id)
    .map((file) => toPlannedFile(file, series, { mediaFiles, versionNames, episodesById, seasonNumbers }))
    .toSorted(comparePlannedFiles);
  const availableFiles = filesInScope(allFiles, input.scope, episodes);
  const selectedSet =
    input.selectedFileIds === undefined
      ? new Set(availableFiles.map((file) => file.id))
      : new Set(input.selectedFileIds.filter((id) => availableFiles.some((file) => file.id === id)));
  const files = availableFiles.filter((file) => selectedSet.has(file.id));
  const { episodesToUnmonitor, seasonsToUnmonitor } =
    series === null
      ? { episodesToUnmonitor: [], seasonsToUnmonitor: [] }
      : unmonitorTargets({ scope: input.scope, allFiles, selectedIds: selectedSet, episodes, seasons });

  const maps: EpisodeDisplayMaps = { episodesById, seasonNumbers, series };
  const finished = planFinishedDownloads(deps, { item, tickedFiles: files, selectedIds: selectedSet, maps });
  const running =
    series === null
      ? { remove: [], keep: [] }
      : planInFlightDownloads(deps, { item, series, episodesToUnmonitor: new Set(episodesToUnmonitor), maps });
  const finishedIds = new Set([...finished.remove, ...finished.keep].map((row) => row.id));
  const downloadsToRemove = [...finished.remove, ...running.remove.filter((row) => !finishedIds.has(row.id))];
  const downloadsToKeep = [...finished.keep, ...running.keep.filter((row) => !finishedIds.has(row.id))];

  // Ensure no duplicate running IDs across remove and keep if somehow mismatched.
  const base: Omit<PartRemovalPlan, "signature"> = {
    itemId: item.id,
    module: input.module,
    itemTitle: item.title,
    scope: input.scope,
    availableFiles,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    downloadsToRemove,
    downloadsToKeep,
    episodesToUnmonitor,
    seasonsToUnmonitor,
    recycleDays: recycleDays(settings),
  };
  return { ...base, signature: planSignature(base) };
}

export interface FilesDeletedData {
  readonly episodes: readonly number[];
  readonly downloadIds: readonly number[];
  readonly recycledId: number | null;
  readonly priorEpisodes: Readonly<Record<string, boolean>>;
  readonly priorSeasons: Readonly<Record<string, boolean>>;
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
