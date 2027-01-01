import type { Database } from "bun:sqlite";
import { todayFor } from "../day";
import { itemPath, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { MediaServer } from "../media-servers/servers";
import { MediaServerError } from "../media-servers/types";
import type { WatchedMediaItem } from "../media-servers/types";
import type { SettingsService } from "../settings";
import { readKeptWatchedKeys, seasonLabelFor, watchedEntryKey } from "./kept";
import { loadWatchedLibraryData } from "./library-data";
import type { SeasonRow, VideoItemRow, WatchedLibraryData } from "./library-data";
import { buildLocalFileIndex, matchAccountWatchStates } from "./match";
import type { FileWatchState } from "./match";
import { enabledWatchedServers, watchedAccountIds, watchedMinAgeDays } from "./settings";

const DAY_MS = 86_400_000;

export interface WatchedMovieEntry {
  readonly key: string;
  readonly kind: "item";
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
  readonly year: number | null;
  readonly href: string;
  readonly sizeBytes: number;
  readonly watchedBy: number;
  readonly lastWatchedAt: string | null;
}

export interface WatchedSeasonEntry {
  readonly key: string;
  readonly kind: "season";
  readonly itemId: number;
  readonly seasonId: number;
  readonly seasonNumber: number;
  readonly seasonLabel: string;
  readonly episodeCount: number;
  readonly module: LibraryModule;
  readonly title: string;
  readonly year: number | null;
  readonly href: string;
  readonly sizeBytes: number;
  readonly watchedBy: number;
  readonly lastWatchedAt: string | null;
}

export type WatchedEntry = WatchedMovieEntry | WatchedSeasonEntry;

export interface UnreachableWatchedServer {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
}

export interface WatchedReport {
  readonly entries: readonly WatchedEntry[];
  readonly totalBytes: number;
  readonly minAgeDays: number;
  readonly needsAccounts: boolean;
  readonly unreachableServers: readonly UnreachableWatchedServer[];
}

export interface ListWatchedTitlesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly mediaServers: readonly MediaServer[];
  readonly activeModules: readonly LibraryModule[];
  readonly nowMs?: number;
}

interface LoadedAccount {
  /** Namespaced as `${serverId}:${accountId}` so different servers never collide. */
  readonly key: string;
  readonly states: ReadonlyMap<number, FileWatchState>;
}

interface WatchMatchContext {
  readonly accounts: readonly LoadedAccount[];
  readonly matchedFileIds: ReadonlySet<number>;
  readonly ambiguousFileIds: ReadonlySet<number>;
  readonly minAgeDays: number;
  readonly nowMs: number;
  readonly today: string;
}

interface FilesAccountSummary {
  readonly inProgress: boolean;
  readonly watched: boolean;
  readonly lastPlayedMs: number | null;
  readonly missingDate: boolean;
}

interface GroupWatchAggregate {
  readonly watcherKeys: ReadonlySet<string>;
  readonly lastWatchedMs: number | null;
  readonly hasUnknownDate: boolean;
}

interface ServerSnapshotResult {
  readonly rawSnapshots: readonly {
    readonly serverId: string;
    readonly byAccount: ReadonlyMap<string, readonly WatchedMediaItem[]>;
  }[];
  readonly activeAccountCount: number;
  readonly unreachableServers: readonly UnreachableWatchedServer[];
}

function emptyReport(
  minAgeDays: number,
  extra: Partial<Pick<WatchedReport, "needsAccounts" | "unreachableServers">> = {},
): WatchedReport {
  return {
    entries: [],
    totalBytes: 0,
    minAgeDays,
    needsAccounts: extra.needsAccounts ?? false,
    unreachableServers: extra.unreachableServers ?? [],
  };
}

function fileIsCertain(fileId: number, context: WatchMatchContext): boolean {
  return context.matchedFileIds.has(fileId) && !context.ambiguousFileIds.has(fileId);
}

function latestTimestamp(current: number | null, candidate: number | null): number | null {
  if (candidate === null) {
    return current;
  }
  return current === null || candidate > current ? candidate : current;
}

function requestersSatisfied(requesters: readonly (string | null)[], watcherKeys: ReadonlySet<string>): boolean {
  return requesters.every((key) => key !== null && watcherKeys.has(key));
}

function passesAgeRule(
  aggregate: GroupWatchAggregate,
  context: Pick<WatchMatchContext, "minAgeDays" | "nowMs">,
): boolean {
  if (context.minAgeDays === 0) {
    return true;
  }
  if (aggregate.hasUnknownDate || aggregate.lastWatchedMs === null) {
    return false;
  }
  return context.nowMs - aggregate.lastWatchedMs >= context.minAgeDays * DAY_MS;
}

function summarizeFilesForAccount(
  fileIds: readonly number[],
  states: ReadonlyMap<number, FileWatchState>,
): FilesAccountSummary {
  let inProgress = false;
  let played = false;
  let lastPlayedMs: number | null = null;
  let missingDate = false;
  for (const fileId of fileIds) {
    const state = states.get(fileId);
    if (state === undefined) {
      continue;
    }
    inProgress ||= state.inProgress;
    if (state.played) {
      played = true;
      const { lastPlayedMs: playedAt } = state;
      if (playedAt === null) {
        missingDate = true;
      } else {
        lastPlayedMs = latestTimestamp(lastPlayedMs, playedAt);
      }
    }
  }
  return { inProgress, watched: !inProgress && played, lastPlayedMs, missingDate };
}

function aggregateMovieAccounts(
  fileIds: readonly number[],
  accounts: readonly LoadedAccount[],
): GroupWatchAggregate | null {
  const watcherKeys = new Set<string>();
  let lastWatchedMs: number | null = null;
  let hasUnknownDate = false;
  for (const account of accounts) {
    const summary = summarizeFilesForAccount(fileIds, account.states);
    if (summary.inProgress) {
      return null;
    }
    if (summary.watched) {
      watcherKeys.add(account.key);
      hasUnknownDate ||= summary.missingDate || summary.lastPlayedMs === null;
      lastWatchedMs = latestTimestamp(lastWatchedMs, summary.lastPlayedMs);
    }
  }
  return { watcherKeys, lastWatchedMs, hasUnknownDate };
}

function lastWatchedIso(aggregate: GroupWatchAggregate): string | null {
  return aggregate.hasUnknownDate || aggregate.lastWatchedMs === null
    ? null
    : new Date(aggregate.lastWatchedMs).toISOString();
}

function evaluateMovie(
  item: VideoItemRow,
  data: WatchedLibraryData,
  context: WatchMatchContext,
): WatchedMovieEntry | null {
  const files = data.filesByItem.get(item.id) ?? [];
  const fileIds = files.map(({ id }) => id);
  if (fileIds.length === 0 || !fileIds.every((id) => fileIsCertain(id, context))) {
    return null;
  }
  const aggregate = aggregateMovieAccounts(fileIds, context.accounts);
  if (aggregate === null || aggregate.watcherKeys.size === 0) {
    return null;
  }
  const requesters = data.requestersByTitle.get(`${item.type}:${item.providerId}`) ?? [];
  if (!requestersSatisfied(requesters, aggregate.watcherKeys) || !passesAgeRule(aggregate, context)) {
    return null;
  }
  return {
    key: watchedEntryKey({ kind: "item", itemId: item.id }),
    kind: "item",
    itemId: item.id,
    module: item.module,
    title: item.title,
    year: item.year,
    href: itemPath(item.module, item.id),
    sizeBytes: files.reduce((sum, file) => sum + file.size, 0),
    watchedBy: aggregate.watcherKeys.size,
    lastWatchedAt: lastWatchedIso(aggregate),
  };
}

function collectSeasonEpisodeFiles(
  seasonId: number,
  data: WatchedLibraryData,
  context: WatchMatchContext,
): { readonly episodesFileIds: readonly (readonly number[])[]; readonly uniqueFileIds: ReadonlySet<number> } | null {
  const episodes = data.episodesBySeason.get(seasonId) ?? [];
  const episodesFileIds: (readonly number[])[] = [];
  const uniqueFileIds = new Set<number>();

  for (const episode of episodes) {
    const fileIds = (data.fileIdsByEpisode.get(episode.id) ?? []).filter((id) => data.filesById.has(id));
    if (fileIds.length === 0) {
      if (episode.monitored || episode.airDate === null || episode.airDate === "" || episode.airDate > context.today) {
        return null;
      }
      continue;
    }
    for (const fileId of fileIds) {
      if (!fileIsCertain(fileId, context)) {
        return null;
      }
      uniqueFileIds.add(fileId);
    }
    episodesFileIds.push(fileIds);
  }
  return episodesFileIds.length === 0 ? null : { episodesFileIds, uniqueFileIds };
}

function seasonStateForAccount(
  episodesFileIds: readonly (readonly number[])[],
  states: ReadonlyMap<number, FileWatchState>,
): {
  readonly status: "in_middle" | "watched" | "unwatched";
  readonly lastPlayedMs: number | null;
  readonly missingDate: boolean;
} {
  let watchedCount = 0;
  let lastPlayedMs: number | null = null;
  let missingDate = false;
  for (const fileIds of episodesFileIds) {
    const ep = summarizeFilesForAccount(fileIds, states);
    if (ep.inProgress) {
      return { status: "in_middle", lastPlayedMs: null, missingDate: false };
    }
    if (ep.watched) {
      watchedCount += 1;
      missingDate ||= ep.missingDate || ep.lastPlayedMs === null;
      lastPlayedMs = latestTimestamp(lastPlayedMs, ep.lastPlayedMs);
    }
  }
  if (watchedCount === 0) {
    return { status: "unwatched", lastPlayedMs: null, missingDate: false };
  }
  if (watchedCount < episodesFileIds.length) {
    return { status: "in_middle", lastPlayedMs: null, missingDate: false };
  }
  return { status: "watched", lastPlayedMs, missingDate };
}

function aggregateSeasonAccounts(
  episodesFileIds: readonly (readonly number[])[],
  accounts: readonly LoadedAccount[],
): GroupWatchAggregate | null {
  const watcherKeys = new Set<string>();
  let lastWatchedMs: number | null = null;
  let hasUnknownDate = false;
  for (const account of accounts) {
    const state = seasonStateForAccount(episodesFileIds, account.states);
    if (state.status === "in_middle") {
      return null;
    }
    if (state.status === "watched") {
      watcherKeys.add(account.key);
      hasUnknownDate ||= state.missingDate || state.lastPlayedMs === null;
      lastWatchedMs = latestTimestamp(lastWatchedMs, state.lastPlayedMs);
    }
  }
  return { watcherKeys, lastWatchedMs, hasUnknownDate };
}

function evaluateSeason(
  target: { readonly series: VideoItemRow; readonly season: SeasonRow },
  data: WatchedLibraryData,
  context: WatchMatchContext,
): WatchedSeasonEntry | null {
  const { series, season } = target;
  const collected = collectSeasonEpisodeFiles(season.id, data, context);
  if (collected === null) {
    return null;
  }
  const aggregate = aggregateSeasonAccounts(collected.episodesFileIds, context.accounts);
  if (aggregate === null || aggregate.watcherKeys.size === 0) {
    return null;
  }
  const requesters = data.requestersByTitle.get(`${series.type}:${series.providerId}`) ?? [];
  if (!requestersSatisfied(requesters, aggregate.watcherKeys) || !passesAgeRule(aggregate, context)) {
    return null;
  }
  let sizeBytes = 0;
  for (const fileId of collected.uniqueFileIds) {
    sizeBytes += data.filesById.get(fileId)?.size ?? 0;
  }
  const baseHref = itemPath(series.module, series.id);
  return {
    key: watchedEntryKey({ kind: "season", itemId: series.id, seasonId: season.id }),
    kind: "season",
    itemId: series.id,
    seasonId: season.id,
    seasonNumber: season.seasonNumber,
    seasonLabel: seasonLabelFor(season.seasonNumber),
    episodeCount: collected.episodesFileIds.length,
    module: series.module,
    title: series.title,
    year: series.year,
    href: `${baseHref}?season=${String(season.id)}#season-${String(season.id)}`,
    sizeBytes,
    watchedBy: aggregate.watcherKeys.size,
    lastWatchedAt: lastWatchedIso(aggregate),
  };
}

function compareEntries(left: WatchedEntry, right: WatchedEntry): number {
  if (right.sizeBytes !== left.sizeBytes) {
    return right.sizeBytes - left.sizeBytes;
  }
  const leftMs = left.lastWatchedAt === null ? Number.MAX_SAFE_INTEGER : Date.parse(left.lastWatchedAt);
  const rightMs = right.lastWatchedAt === null ? Number.MAX_SAFE_INTEGER : Date.parse(right.lastWatchedAt);
  if (leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  const byTitle = left.title.localeCompare(right.title, undefined, { numeric: true });
  if (byTitle !== 0) {
    return byTitle;
  }
  const leftSeason = left.kind === "season" ? left.seasonNumber : -1;
  const rightSeason = right.kind === "season" ? right.seasonNumber : -1;
  return leftSeason - rightSeason;
}

async function fetchServerSnapshots(
  selections: readonly { readonly server: MediaServer; readonly selectedIds: readonly string[] }[],
): Promise<ServerSnapshotResult> {
  const unreachableServers: UnreachableWatchedServer[] = [];
  const rawSnapshots: {
    readonly serverId: string;
    readonly byAccount: ReadonlyMap<string, readonly WatchedMediaItem[]>;
  }[] = [];
  let activeAccountCount = 0;

  await Promise.all(
    selections.map(async ({ server, selectedIds }) => {
      try {
        const snapshot = await server.service.watchedSnapshot(selectedIds);
        activeAccountCount += snapshot.activeAccountIds.length;
        rawSnapshots.push({ serverId: server.adapter.id, byAccount: snapshot.byAccount });
      } catch (error) {
        if (error instanceof MediaServerError) {
          unreachableServers.push({ id: server.adapter.id, name: server.adapter.name, reason: error.message });
          return;
        }
        throw error;
      }
    }),
  );

  return {
    rawSnapshots,
    activeAccountCount,
    unreachableServers: unreachableServers.toSorted((left, right) => left.name.localeCompare(right.name)),
  };
}

function buildMatchContext(
  data: WatchedLibraryData,
  rawSnapshots: ServerSnapshotResult["rawSnapshots"],
  timing: { readonly minAgeDays: number; readonly nowMs: number; readonly today: string },
): WatchMatchContext {
  const fileIndex = buildLocalFileIndex(data.files, data.rootFolders);
  const accounts: LoadedAccount[] = [];
  const matchedFileIds = new Set<number>();
  const ambiguousFileIds = new Set<number>();

  for (const { serverId, byAccount } of rawSnapshots) {
    for (const [accountId, serverItems] of byAccount) {
      const matched = matchAccountWatchStates(fileIndex, serverItems);
      accounts.push({ key: `${serverId}:${accountId}`, states: matched.states });
      for (const fileId of matched.states.keys()) {
        matchedFileIds.add(fileId);
      }
      for (const fileId of matched.ambiguousFileIds) {
        ambiguousFileIds.add(fileId);
      }
    }
  }

  return {
    accounts,
    matchedFileIds,
    ambiguousFileIds,
    minAgeDays: timing.minAgeDays,
    nowMs: timing.nowMs,
    today: timing.today,
  };
}

function collectEntries(data: WatchedLibraryData, context: WatchMatchContext): readonly WatchedEntry[] {
  const entries: WatchedEntry[] = [];
  for (const item of data.items) {
    if (libraryFor(item.module).wantedAs === "episodes") {
      for (const season of data.seasonsBySeries.get(item.id) ?? []) {
        const entry = evaluateSeason({ series: item, season }, data, context);
        if (entry !== null) {
          entries.push(entry);
        }
      }
    } else {
      const entry = evaluateMovie(item, data, context);
      if (entry !== null) {
        entries.push(entry);
      }
    }
  }
  return entries.toSorted(compareEntries);
}

/**
 * Reads live watched state from enabled media servers and returns movies and completed
 * series seasons eligible for deletion suggestions, largest first. Never logs watch data.
 */
export async function listWatchedTitles(deps: ListWatchedTitlesDeps): Promise<WatchedReport> {
  const { db, settings, mediaServers, activeModules, nowMs = Date.now() } = deps;
  const minAgeDays = watchedMinAgeDays(settings);
  const videoModules = activeModules.filter((module) => libraryFor(module).media === "video");
  const enabledServers = enabledWatchedServers(settings, mediaServers, activeModules);
  if (videoModules.length === 0 || enabledServers.length === 0) {
    return emptyReport(minAgeDays);
  }
  const selections = enabledServers
    .map((server) => ({ server, selectedIds: watchedAccountIds(settings, server.adapter.id) }))
    .filter(({ selectedIds }) => selectedIds.length > 0);
  if (selections.length === 0) {
    return emptyReport(minAgeDays, { needsAccounts: true });
  }
  const fetched = await fetchServerSnapshots(selections);
  if (fetched.unreachableServers.length > 0) {
    return emptyReport(minAgeDays, { unreachableServers: fetched.unreachableServers });
  }
  if (fetched.activeAccountCount === 0) {
    return emptyReport(minAgeDays, { needsAccounts: true });
  }
  const data = loadWatchedLibraryData(db, videoModules);
  const keptKeys = readKeptWatchedKeys(db);
  const context = buildMatchContext(data, fetched.rawSnapshots, {
    minAgeDays,
    nowMs,
    today: todayFor(settings, new Date(nowMs)),
  });
  const entries = collectEntries(data, context).filter((entry) => !keptKeys.has(entry.key));
  return {
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    minAgeDays,
    needsAccounts: false,
    unreachableServers: [],
  };
}
