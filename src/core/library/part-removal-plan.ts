import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import type { DownloadRepository } from "../downloads/types";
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
import { planReplacementActions } from "./part-removal-history";
import type { ReleaseToBlock, ReplacementScope, VersionMonitorTarget } from "./part-removal-history";

export type PartRemovalIntent = "stop" | "replace";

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
  readonly importedAt: string;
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

export type VersionToUnmonitor = VersionMonitorTarget;

export interface PartRemovalPlan {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly itemTitle: string;
  readonly scope: PartRemovalScope;
  readonly after: PartRemovalIntent;
  readonly deleteNow: boolean;
  readonly availableFiles: readonly PlannedFile[];
  readonly files: readonly PlannedFile[];
  readonly totalBytes: number;
  readonly downloadsToRemove: readonly PlannedDownload[];
  readonly downloadsToKeep: readonly PlannedDownload[];
  readonly episodesToUnmonitor: readonly number[];
  readonly seasonsToUnmonitor: readonly number[];
  readonly unmonitorItem: boolean;
  readonly versionsToUnmonitor: readonly VersionToUnmonitor[];
  readonly monitorItem: boolean;
  readonly episodesToMonitor: readonly number[];
  readonly versionsToMonitor: readonly VersionToUnmonitor[];
  readonly releasesToBlock: readonly ReleaseToBlock[];
  readonly replacementScopes: readonly ReplacementScope[];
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
  /** Defaults to "stop" ("Do not get it again"). */
  readonly after?: PartRemovalIntent;
  /** When after === "replace", removes existing files now instead of waiting for import. */
  readonly deleteNow?: boolean;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function episodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${twoDigits(seasonNumber)}E${twoDigits(episodeNumber)}`;
}

export function formatEpisodeLabel(
  episodeIds: readonly number[],
  episodesById: ReadonlyMap<number, Pick<EpisodeRow, "seasonId" | "episodeNumber">>,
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
    importedAt: file.importedAt,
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
  if (row.itemId === context.currentItemId) {
    if (context.maps.series === null) {
      return row.relativePath;
    }
    const links = createMediaFilesRepository(db).findEpisodeIds(row.id);
    const label = formatEpisodeLabel(links, context.maps.episodesById, context.maps.seasonNumbers);
    return label === "" ? row.relativePath : label;
  }
  const title = db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(row.itemId)?.title;
  return title ?? row.relativePath;
}

interface HolderRow {
  readonly id: number;
  readonly itemId: number;
  readonly relativePath: string;
}

/** Decides which finished torrents go and which stay once `removedFileIds` leave the library. */
export function planFinishedDownloads(
  deps: Pick<PlanPartRemovalDeps, "db" | "downloads">,
  input: {
    readonly sourceIds: readonly number[];
    readonly removedFileIds: ReadonlySet<number>;
    readonly describeHolder: (row: HolderRow) => string;
  },
): { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] } {
  const { db, downloads } = deps;
  const { sourceIds, removedFileIds, describeHolder } = input;
  const remove: PlannedDownload[] = [];
  const keep: PlannedDownload[] = [];

  for (const downloadId of new Set(sourceIds)) {
    const download = downloads.findDownload(downloadId);
    if (download === null || download.status === "deleted") {
      continue;
    }
    const client = downloads.findDownloadClient(download.downloadClientId);
    const clientInfo = { clientName: client?.name ?? "Download client", clientEnabled: client?.enabled ?? false };
    const holders = db
      .query<HolderRow, [number]>(
        "SELECT id, item_id AS itemId, relative_path AS relativePath FROM media_files WHERE source_download_id = ?",
      )
      .all(downloadId)
      .filter((row) => !removedFileIds.has(row.id));

    if (holders.length === 0) {
      remove.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "remove",
        reason: "No kept library files came from this torrent.",
        heldItems: [],
        ...clientInfo,
      });
    } else {
      keep.push({
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "keep",
        reason: "Disk space is not free until this torrent goes.",
        heldItems: [...new Set(holders.map((row) => describeHolder(row)))].toSorted(),
        ...clientInfo,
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

function planItemInFlightDownloads(deps: PlanPartRemovalDeps, itemId: number): PlannedDownload[] {
  const { downloads } = deps;
  return downloads
    .listDownloadsByItem(itemId)
    .filter((row) => IN_FLIGHT_STATUSES.has(row.status))
    .map((download): PlannedDownload => {
      const client = downloads.findDownloadClient(download.downloadClientId);
      return {
        id: download.id,
        releaseTitle: download.releaseTitle,
        status: download.status,
        action: "cancel",
        reason: "Running download for this title.",
        heldItems: [],
        clientName: client?.name ?? "Download client",
        clientEnabled: client?.enabled ?? false,
      };
    });
}

const signatureHash = (value: unknown): string => Bun.hash(JSON.stringify(value)).toString(36);

function planSignature(
  plan: Omit<PartRemovalPlan, "signature">,
  monitor: {
    readonly item: boolean;
    readonly seasons: readonly (readonly [number, boolean])[];
    readonly episodes: readonly (readonly [number, boolean])[];
    readonly versions: readonly (readonly [number, boolean])[];
  },
): string {
  const base = signatureHash([
    plan.itemId,
    plan.module,
    plan.files.map(({ id, path, size, exists, episodeIds }) => [id, path, size, exists, episodeIds]),
    plan.episodesToUnmonitor,
    plan.seasonsToUnmonitor,
    plan.unmonitorItem,
    plan.versionsToUnmonitor.map(({ id }) => id),
    monitor,
    plan.recycleDays,
  ]);
  if (plan.after === "replace" && !plan.deleteNow) {
    return `k:${base}`;
  }
  const torrents = signatureHash([
    plan.downloadsToRemove.map(({ id, action, status }) => [id, action, status]),
    plan.downloadsToKeep.map(({ id, action, status, heldItems }) => [id, action, status, heldItems]),
  ]);
  return `d:${base}:${torrents}`;
}

function planDownloadsForRemoval(
  deps: PlanPartRemovalDeps,
  input: {
    readonly item: ItemRow;
    readonly series: Series | null;
    readonly after: PartRemovalIntent;
    readonly files: readonly PlannedFile[];
    readonly selectedSet: ReadonlySet<number>;
    readonly episodesToUnmonitor: ReadonlySet<number>;
    readonly maps: EpisodeDisplayMaps;
  },
): { readonly downloadsToRemove: readonly PlannedDownload[]; readonly downloadsToKeep: readonly PlannedDownload[] } {
  const { item, series, after, files, selectedSet, episodesToUnmonitor, maps } = input;
  const finished = planFinishedDownloads(deps, {
    sourceIds: files.flatMap((file) => file.sourceDownloadId ?? []),
    removedFileIds: selectedSet,
    describeHolder: (row) => describeHeldFile(deps.db, row, { currentItemId: item.id, maps }),
  });
  let running: { readonly remove: PlannedDownload[]; readonly keep: PlannedDownload[] };
  if (after === "replace") {
    running = { remove: [], keep: [] };
  } else if (series === null) {
    running = { remove: files.length > 0 ? planItemInFlightDownloads(deps, item.id) : [], keep: [] };
  } else {
    running = planInFlightDownloads(deps, { item, series, episodesToUnmonitor, maps });
  }
  const finishedIds = new Set([...finished.remove, ...finished.keep].map((row) => row.id));
  return {
    downloadsToRemove: [...finished.remove, ...running.remove.filter((row) => !finishedIds.has(row.id))],
    downloadsToKeep: [...finished.keep, ...running.keep.filter((row) => !finishedIds.has(row.id))],
  };
}

function selectFilesForPlan(
  allFiles: readonly PlannedFile[],
  options: {
    readonly scope: PartRemovalScope;
    readonly episodes: readonly EpisodeRow[];
    readonly selectedFileIds?: readonly number[];
  },
): {
  readonly availableFiles: readonly PlannedFile[];
  readonly files: readonly PlannedFile[];
  readonly selectedSet: ReadonlySet<number>;
} {
  const availableFiles = filesInScope(allFiles, options.scope, options.episodes);
  const selectedSet =
    options.selectedFileIds === undefined
      ? new Set(availableFiles.map((file) => file.id))
      : new Set(options.selectedFileIds.filter((id) => availableFiles.some((file) => file.id === id)));
  return { availableFiles, selectedSet, files: availableFiles.filter((file) => selectedSet.has(file.id)) };
}

/** Computes the exact removal plan shown to the admin and executed on confirmation. */
export function planPartRemoval(deps: PlanPartRemovalDeps, input: PlanPartRemovalInput): PartRemovalPlan | null {
  const { db, library, downloads, settings } = deps;
  const item = library.findItemById(input.itemId);
  if (item === null || item.module !== input.module) {
    return null;
  }
  const after: PartRemovalIntent = input.after ?? "stop";
  const deleteNow = after === "stop" || (input.deleteNow ?? true);
  const byEpisode = libraryFor(input.module).wantedAs === "episodes";
  const episodes = byEpisode ? library.findEpisodesBySeries(item.id) : [];
  const seasons = byEpisode ? library.findSeasonsBySeries(item.id) : [];
  const series = byEpisode ? loadSeries(library, item.id) : null;
  const episodesById = new Map(episodes.map((ep) => [ep.id, ep]));
  const seasonNumbers = new Map(seasons.map((season) => [season.id, season.seasonNumber]));
  const itemVersions = createVersionsRepository(db).ofItems([item.id]);
  const versionNames = new Map(itemVersions.map((v) => [v.id, v.name]));
  const mediaFiles = createMediaFilesRepository(db);
  const allFiles = mediaFiles
    .findMediaFilesByItem(item.id)
    .map((file) => toPlannedFile(file, series, { mediaFiles, versionNames, episodesById, seasonNumbers }))
    .toSorted(comparePlannedFiles);
  const scope: PartRemovalScope = byEpisode ? input.scope : { kind: "item" };
  const { availableFiles, files, selectedSet } = selectFilesForPlan(allFiles, {
    scope,
    episodes,
    selectedFileIds: input.selectedFileIds,
  });
  const stopTargets =
    series === null
      ? { episodesToUnmonitor: [], seasonsToUnmonitor: [] }
      : unmonitorTargets({ scope, allFiles, selectedIds: selectedSet, episodes, seasons });
  const unmonitorItem = !byEpisode && files.length > 0;
  const replacement = planReplacementActions({ after, byEpisode, item, files, episodesById, itemVersions, downloads });
  const { downloadsToRemove, downloadsToKeep } = planDownloadsForRemoval(deps, {
    item,
    series,
    after,
    files,
    selectedSet,
    episodesToUnmonitor: new Set(stopTargets.episodesToUnmonitor),
    maps: { episodesById, seasonNumbers, series },
  });
  const base: Omit<PartRemovalPlan, "signature"> = {
    itemId: item.id,
    module: input.module,
    itemTitle: item.title,
    scope,
    after,
    deleteNow,
    availableFiles,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    downloadsToRemove,
    downloadsToKeep,
    ...stopTargets,
    unmonitorItem,
    versionsToUnmonitor: unmonitorItem ? itemVersions.map(({ id, name }) => ({ id, name })) : [],
    ...replacement,
    recycleDays: recycleDays(settings),
  };
  return {
    ...base,
    signature: planSignature(base, {
      item: item.monitor,
      seasons: seasons.map(({ id, monitored }) => [id, monitored]),
      episodes: episodes.map(({ id, monitored }) => [id, monitored]),
      versions: itemVersions.map(({ id, monitor }) => [id, monitor]),
    }),
  };
}
