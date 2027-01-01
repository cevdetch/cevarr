import type { Database } from "bun:sqlite";
import { clientProtocol } from "../downloads/client-protocol";
import { torrentHash } from "../downloads/info-hash";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import type { PlacementPlan } from "../import/planner";
import { seasonsSpanned } from "../releases/numbered-episodes";
import { coveredEpisodes } from "../releases/wanted";
import type { Series } from "../releases/wanted";
import type { EpisodeRow, ItemRow, LibraryRepository, SeasonRow } from "./repository";
import type { ItemVersion } from "./versions";

export interface ReleaseToBlock {
  readonly itemId: number;
  readonly releaseTitle: string;
  readonly indexerId: number | null;
  readonly infoHash: string;
}

export interface CreatedBlockEntry {
  readonly id: number;
  readonly releaseTitle: string;
  readonly createdAt: string;
}

export interface CreatedReplacementEntry {
  readonly id: number;
  readonly episodeId: number | null;
  readonly versionId: number | null;
  readonly createdAt: string;
}

export interface ReplacementScope {
  readonly episodeId: number | null;
  readonly versionId: number | null;
}

export interface VersionMonitorTarget {
  readonly id: number;
  readonly name: string;
}

export interface FilesDeletedData {
  readonly episodes: readonly number[];
  readonly downloadIds: readonly number[];
  readonly recycledId: number | null;
  readonly priorEpisodes: Readonly<Record<string, boolean>>;
  readonly priorSeasons: Readonly<Record<string, boolean>>;
  readonly priorItemMonitor?: boolean | undefined;
  readonly priorVersions: Readonly<Record<string, boolean>>;
  readonly createdBlocks: readonly CreatedBlockEntry[];
  readonly createdRequests: readonly CreatedReplacementEntry[];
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

function readOptionalInt(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function readCreatedBlocks(value: unknown): CreatedBlockEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): CreatedBlockEntry[] => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "number" ||
      !Number.isInteger(entry.id) ||
      typeof entry.releaseTitle !== "string" ||
      typeof entry.createdAt !== "string"
    ) {
      return [];
    }
    return [{ id: entry.id, releaseTitle: entry.releaseTitle, createdAt: entry.createdAt }];
  });
}

function readCreatedRequests(value: unknown): CreatedReplacementEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): CreatedReplacementEntry[] => {
    if (!isRecord(entry) || typeof entry.id !== "number" || !Number.isInteger(entry.id)) {
      return [];
    }
    const episodeId = readOptionalInt(entry.episodeId);
    const versionId = readOptionalInt(entry.versionId);
    if (episodeId === undefined || versionId === undefined || typeof entry.createdAt !== "string") {
      return [];
    }
    return [{ id: entry.id, episodeId, versionId, createdAt: entry.createdAt }];
  });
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
    createdBlocks: readCreatedBlocks(parsed.createdBlocks),
    createdRequests: readCreatedRequests(parsed.createdRequests),
  };
}

/** Collects unique releases (title + torrent hash, title only for Usenet) to block on replacement (Rule 15). */
function collectReleasesToBlock(
  downloads: Pick<DownloadRepository, "findDownload" | "findDownloadClient">,
  itemId: number,
  sourceDownloadIds: readonly (number | null)[],
): ReleaseToBlock[] {
  const uniqueIds = [...new Set(sourceDownloadIds.filter((id): id is number => id !== null))];
  const seen = new Set<string>();
  const blocked: ReleaseToBlock[] = [];
  for (const downloadId of uniqueIds) {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      continue;
    }
    const client = downloads.findDownloadClient(download.downloadClientId);
    const infoHash = client !== null && clientProtocol(client) === "usenet" ? "" : torrentHash(download.clientId);
    const key = `${download.releaseTitle}\0${infoHash}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    blocked.push({
      itemId,
      releaseTitle: download.releaseTitle,
      indexerId: download.indexerId,
      infoHash,
    });
  }
  return blocked;
}

/** Computes replacement scopes, monitoring turn-ons (Rule 20), and releases to block (Rule 15). */
export function planReplacementActions(options: {
  readonly after: "stop" | "replace";
  readonly byEpisode: boolean;
  readonly item: ItemRow;
  readonly files: readonly {
    readonly episodeIds: readonly number[];
    readonly versionId: number | null;
    readonly sourceDownloadId: number | null;
  }[];
  readonly episodesById: ReadonlyMap<number, EpisodeRow>;
  readonly itemVersions: readonly ItemVersion[];
  readonly downloads: Pick<DownloadRepository, "findDownload" | "findDownloadClient">;
}): {
  readonly monitorItem: boolean;
  readonly episodesToMonitor: readonly number[];
  readonly versionsToMonitor: readonly VersionMonitorTarget[];
  readonly releasesToBlock: readonly ReleaseToBlock[];
  readonly replacementScopes: readonly ReplacementScope[];
} {
  const { after, byEpisode, item, files, episodesById, itemVersions, downloads } = options;
  if (files.length === 0) {
    return {
      monitorItem: false,
      episodesToMonitor: [],
      versionsToMonitor: [],
      releasesToBlock: [],
      replacementScopes: [],
    };
  }
  const targetedFiles = byEpisode ? files.filter((file) => file.episodeIds.length > 0) : files;
  const tickedEpIds = [...new Set(targetedFiles.flatMap((file) => file.episodeIds))].toSorted((a, b) => a - b);
  const episodesToMonitor = byEpisode ? tickedEpIds.filter((id) => episodesById.get(id)?.monitored === false) : [];
  const fileVersionIds = new Set(targetedFiles.map((file) => file.versionId).filter((id): id is number => id !== null));
  const versionsToMonitor = itemVersions
    .filter((v) => fileVersionIds.has(v.id) && !v.monitor)
    .map(({ id, name }) => ({ id, name }));
  const monitorItem = targetedFiles.length > 0 && !item.monitor;
  if (after !== "replace") {
    return {
      monitorItem,
      episodesToMonitor,
      versionsToMonitor,
      releasesToBlock: [],
      replacementScopes: [],
    };
  }
  const seen = new Set<string>();
  const replacementScopes: ReplacementScope[] = [];
  const push = (episodeId: number | null, versionId: number | null): void => {
    const key = `${String(episodeId)}:${String(versionId)}`;
    if (!seen.has(key)) {
      seen.add(key);
      replacementScopes.push({ episodeId, versionId });
    }
  };
  for (const file of targetedFiles) {
    if (byEpisode) {
      for (const episodeId of file.episodeIds) {
        push(episodeId, file.versionId);
      }
    } else {
      push(null, file.versionId);
    }
  }
  const releasesToBlock = collectReleasesToBlock(
    downloads,
    item.id,
    files.map((file) => file.sourceDownloadId),
  );
  return { monitorItem, episodesToMonitor, versionsToMonitor, releasesToBlock, replacementScopes };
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

/** Scopes season and episode monitor state to the target and any episodes covered by its files. */
export function scopedMonitorState(
  scope:
    | { readonly kind: "item" }
    | { readonly kind: "season"; readonly seasonId: number }
    | { readonly kind: "episode"; readonly episodeId: number },
  lists: {
    readonly seasons: readonly SeasonRow[];
    readonly episodes: readonly EpisodeRow[];
    readonly episodesById: ReadonlyMap<number, EpisodeRow>;
    readonly coveredEpisodeIds?: ReadonlySet<number>;
  },
): {
  readonly seasons: readonly (readonly [number, boolean])[];
  readonly episodes: readonly (readonly [number, boolean])[];
} {
  const { seasons, episodes, episodesById, coveredEpisodeIds } = lists;
  if (scope.kind === "item") {
    return {
      seasons: seasons.map(({ id, monitored }) => [id, monitored]),
      episodes: episodes.map(({ id, monitored }) => [id, monitored]),
    };
  }
  const relevantEpisodes = new Set<number>(coveredEpisodeIds);
  const relevantSeasons = new Set<number>();
  if (scope.kind === "season") {
    relevantSeasons.add(scope.seasonId);
    for (const ep of episodes) {
      if (ep.seasonId === scope.seasonId) {
        relevantEpisodes.add(ep.id);
      }
    }
  } else {
    relevantEpisodes.add(scope.episodeId);
  }
  for (const epId of relevantEpisodes) {
    const seasonId = episodesById.get(epId)?.seasonId;
    if (seasonId !== undefined) {
      relevantSeasons.add(seasonId);
    }
  }
  return {
    seasons: seasons.filter(({ id }) => relevantSeasons.has(id)).map(({ id, monitored }) => [id, monitored]),
    episodes: episodes.filter(({ id }) => relevantEpisodes.has(id)).map(({ id, monitored }) => [id, monitored]),
  };
}

/** Episodes a single in-flight download covers, including explicit season spans like S01-S02; null when unknown. */
export function coveredDownloadEpisodes(
  download: Pick<DownloadRow, "episodeId" | "releaseTitle" | "versionId">,
  series: Series,
): ReadonlySet<number> | null {
  const span = download.episodeId === null ? seasonsSpanned(download.releaseTitle, series.counted) : null;
  if (span !== null) {
    const [first, last] = span;
    const covered = new Set<number>();
    for (let seasonNumber = first; seasonNumber <= last; seasonNumber += 1) {
      const matches = series.episodes.filter(
        (episode) =>
          series.seasonNumbers.get(episode.seasonId) === seasonNumber || episode.tvdbSeasonNumber === seasonNumber,
      );
      if (matches.length === 0) {
        return null;
      }
      for (const episode of matches) {
        covered.add(episode.id);
      }
    }
    return covered;
  }
  return coveredEpisodes([download], series);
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
