/* eslint-disable import/max-dependencies -- the choice draws on library, files, downloads and releases */
import type { Database } from "bun:sqlite";
import path from "node:path";
import { infoHashFromLink, normalizeInfoHash } from "../downloads/qbittorrent";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import type { IndexerRegistry } from "../indexers/registry";
import type { IndexerRow, Release } from "../indexers/types";
import {
  type EpisodeRow,
  findMonitoredItems,
  type ItemRow,
  type LibraryRepository,
} from "../library/repository";
import type { Logger } from "../logging";
import type { SeenReleases } from "../seen-releases";
import type { SettingsService } from "../settings";
import { createMusicRepository } from "../music/repository";
import { translateEpisode } from "./matcher";
import { createReleaseMatcher, type ReleaseMatcher } from "./matching";
import { namedEpisodes, parseRelease, qualityOf } from "./parser";
import { defaultProfileFor, effectiveDelayMinutes, findQuality, languageMatches } from "./quality";
import { REASON_BELOW_CUTOFF, rankReleases } from "./ranking";
import type { ReleasesRepository } from "./repository";
import { parseQualityFor, parseReleaseFor } from "./rules";
import type { QualityProfile, RankedRelease } from "./types";
import { isLibraryModule, libraryFor, type LibraryModule } from "../libraries";

export interface GrabTarget {
  readonly itemId: number;
  readonly episodeId: number | null;
  /** Ladder index of the current file, null when missing. */
  readonly upgradeFrom: number | null;
}

export interface GrabCandidate {
  readonly release: Release;
  readonly indexerId: number | null;
}

export interface PlannedGrab extends GrabCandidate {
  readonly target: GrabTarget;
  /** Next best releases, tried when the client turns the one before down. */
  readonly fallbacks: readonly GrabCandidate[];
}

export interface GrabPlan {
  readonly grabs: readonly PlannedGrab[];
  readonly held: readonly { readonly release: Release; readonly delayMinutes: number }[];
}

export interface ReplacementOptions {
  readonly currentTitle: string;
  readonly releases: readonly Release[];
  readonly excludeTitles: ReadonlySet<string>;
}

export interface GrabDecision {
  /** Wanted targets of one item; empty when nothing may be grabbed. */
  readonly wantedTargets: (itemId: number) => readonly GrabTarget[];
  /** Best release per wanted target, over all monitored items or only `itemId`. */
  readonly plan: (
    module: LibraryModule,
    releases: readonly Release[],
    options?: { readonly itemId?: number },
  ) => GrabPlan;
  /**
   * All releases ranked under the item's profile, for manual search. No wanted
   * check; a release that is not the album is turned down with the reason.
   */
  readonly rank: (itemId: number, releases: readonly Release[]) => readonly RankedRelease[];
  /** What to search indexers for to find an item that is wanted as a whole. */
  readonly queries: (item: ItemRow) => readonly string[];
  /** Best stand-in for a failed download, or null. */
  readonly replacement: (itemId: number, options: ReplacementOptions) => Release | null;
}

export interface GrabDecisionOptions {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly indexers: IndexerRegistry;
  readonly seenReleases: SeenReleases;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const IN_FLIGHT_STATUSES = new Set(["grabbed", "downloading", "paused", "completed"]);

/** Releases one planned grab may try. */
const CANDIDATE_LIMIT = 3;

function isMultiEpisode(title: string): boolean {
  return (namedEpisodes(title)?.episodes.length ?? 0) > 1;
}

/** Whether the item is of the type its library holds. */
function belongsToLibrary({ module, type }: ItemRow): boolean {
  return isLibraryModule(module) && libraryFor(module).itemType === type;
}

function isByEpisode(item: ItemRow): boolean {
  return (
    belongsToLibrary(item) &&
    isLibraryModule(item.module) &&
    libraryFor(item.module).wantedAs === "episodes"
  );
}

interface Series {
  readonly episodes: readonly EpisodeRow[];
  /** Season row id to season number. */
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly monitoredSeasons: ReadonlySet<number>;
}

/** Episodes a number names, read as library and as TVDB numbering. */
function episodesNamed(series: Series, season: number, number: number): readonly EpisodeRow[] {
  return series.episodes.filter(
    (episode) =>
      (series.seasonNumbers.get(episode.seasonId) === season && episode.episodeNumber === number) ||
      (episode.tvdbSeasonNumber === season && episode.tvdbEpisodeNumber === number),
  );
}

/** Episodes an unlinked file covers; null when it cannot be placed. */
function unlinkedEpisodes(file: MediaFileRow, series: Series): readonly number[] | null {
  const named = namedEpisodes(path.basename(file.relativePath));
  // S00E00 is no episode: the file could be any of them.
  if (named?.season === 0 && named.episodes.includes(0)) {
    return null;
  }
  // Specials that match nothing are ignored.
  if (named?.season === 0 && named.episodes.length === 0) {
    return [];
  }
  if (named === null || named.episodes.length === 0) {
    return null;
  }
  const covered: number[] = [];
  for (const number of named.episodes) {
    const matches = episodesNamed(series, named.season, number);
    if (matches.length === 0 && named.season !== 0) {
      return null;
    }
    covered.push(...matches.map((episode) => episode.id));
  }
  return covered;
}

/** Further episodes named by a linked file that holds more than one. */
function extraEpisodes(file: MediaFileRow, series: Series): readonly number[] {
  const named = namedEpisodes(path.basename(file.relativePath));
  if (named === null || named.episodes.length < 2) {
    return [];
  }
  return named.episodes.flatMap((number) =>
    episodesNamed(series, named.season, number).map((episode) => episode.id),
  );
}

function episodeIdFor(series: Series, release: Release): number | null {
  const { season, episode } = parseRelease(release.title);
  if (season === null || episode === null) {
    return null;
  }
  return (
    translateEpisode({
      episodes: series.episodes,
      seasonNumbers: series.seasonNumbers,
      releaseSeason: season,
      releaseEpisode: episode,
    })?.id ?? null
  );
}

function loadSeries(library: LibraryRepository, itemId: number): Series {
  const seasons = library.findSeasonsBySeries(itemId);
  return {
    episodes: library.findEpisodesBySeries(itemId),
    seasonNumbers: new Map(seasons.map((season) => [season.id, season.seasonNumber])),
    monitoredSeasons: new Set(
      seasons.filter((season) => season.monitored).map((season) => season.id),
    ),
  };
}

/** Episodes these downloads cover; null when the whole series is. */
function coveredEpisodes(rows: readonly DownloadRow[], series: Series): ReadonlySet<number> | null {
  const { episodes, seasonNumbers } = series;
  const covered = new Set<number>();
  for (const row of rows) {
    const named = namedEpisodes(row.releaseTitle);
    if (row.episodeId !== null) {
      covered.add(row.episodeId);
    } else if (named === null) {
      return null;
    } else if (named.episodes.length === 0) {
      for (const episode of episodes) {
        if (
          seasonNumbers.get(episode.seasonId) === named.season ||
          episode.tvdbSeasonNumber === named.season
        ) {
          covered.add(episode.id);
        }
      }
    }
    for (const releaseEpisode of named?.episodes ?? []) {
      const episode = translateEpisode({
        episodes,
        seasonNumbers,
        releaseSeason: named?.season ?? 0,
        releaseEpisode,
      });
      if (episode !== null) {
        covered.add(episode.id);
      }
    }
  }
  return covered;
}

/** Whether another download in flight is for the same movie or episodes. */
export function hasOtherDownloadInFlight(
  context: { readonly library: LibraryRepository; readonly downloads: DownloadRepository },
  download: DownloadRow,
): boolean {
  const { library, downloads } = context;
  const { itemId } = download;
  if (itemId === null) {
    return false;
  }
  const others = downloads
    .listDownloadsByItem(itemId)
    .filter((row) => row.id !== download.id && IN_FLIGHT_STATUSES.has(row.status));
  if (others.length === 0) {
    return false;
  }
  const item = library.findItemById(itemId);
  if (item === null || !isByEpisode(item)) {
    return true;
  }
  const series = loadSeries(library, itemId);
  const own = coveredEpisodes([download], series);
  const theirs = coveredEpisodes(others, series);
  return own === null || theirs === null || [...own].some((episodeId) => theirs.has(episodeId));
}

/** The torrent hash a release announces, or null. */
function releaseHash(release: Release): string | null {
  const announced = release.infohash ?? "";
  return announced === "" ? infoHashFromLink(release.link ?? "") : normalizeInfoHash(announced);
}

/** The guid under which a release is recorded in seen_releases. */
export function releaseGuid(release: Release): string {
  return release.guid ?? release.infohash ?? release.title;
}

function turnedDown(entry: RankedRelease, reason: string): RankedRelease {
  return { ...entry, accepted: false, reason };
}

export function createGrabDecision(options: GrabDecisionOptions): GrabDecision {
  const { db, library, releases, downloads, indexers, seenReleases, settings, logger } = options;
  const now = options.now ?? ((): Date => new Date());
  const mediaFiles = createMediaFilesRepository(db);
  const music = createMusicRepository(db);
  const reportedSeries = new Set<number>();

  function profileFor(item: ItemRow): QualityProfile {
    return (
      releases.findItemQualityProfile(item.id) ??
      defaultProfileFor(isLibraryModule(item.module) ? item.module : "tv")
    );
  }

  function blocklist(): Set<string> {
    return new Set(releases.listBlocklist().map((row) => row.release_title));
  }

  function rankUnder(
    profile: QualityProfile,
    found: readonly Release[],
    ranking: { readonly blocklisted: Set<string>; readonly rows: readonly IndexerRow[] },
  ): readonly RankedRelease[] {
    return rankReleases(found, {
      profile,
      blocklistedTitles: ranking.blocklisted,
      indexerPriority: (name) => ranking.rows.find((row) => row.name === name)?.priority ?? 0,
      now,
    });
  }

  /**
   * Ladder index of a file: the better of its own quality and the one in its source
   * download's title; -1 when neither is known or either is outside the ladder.
   */
  function ladderIndex(file: MediaFileRow, profile: QualityProfile): number {
    const { mediaType } = profile;
    const own =
      file.quality === null
        ? qualityOf(parseReleaseFor(mediaType, path.basename(file.relativePath)))
        : parseQualityFor(mediaType, file.quality);
    // The quality of an audio file is measured, so its title cannot know better.
    if (libraryFor(mediaType).media === "audio" && own !== null) {
      return findQuality(profile, own);
    }
    const source =
      file.sourceDownloadId === null ? null : downloads.findDownload(file.sourceDownloadId);
    const released =
      source === null ? null : qualityOf(parseReleaseFor(mediaType, source.releaseTitle));
    const indexes = [own, released].flatMap((quality) =>
      quality === null ? [] : [findQuality(profile, quality)],
    );
    return indexes.length === 0 || indexes.includes(-1) ? -1 : Math.min(...indexes);
  }

  /** Ladder index to upgrade from, or null when these files must be kept. */
  function upgradeableIndex(
    files: readonly MediaFileRow[],
    profile: QualityProfile,
  ): number | null {
    const indexes = files.map((file) => ladderIndex(file, profile));
    if (indexes.includes(-1)) {
      return null;
    }
    const best = Math.min(...indexes);
    return best > profile.cutoff ? best : null;
  }

  /** Whether the day an album comes out is known and still ahead. */
  function isUnreleased(item: ItemRow): boolean {
    const date = music.findAlbum(item.id)?.releaseDate ?? "";
    return date > now().toISOString().slice(0, date.length);
  }

  function wholeItemTargets(item: ItemRow): readonly GrabTarget[] {
    const busy = downloads
      .listDownloadsByItem(item.id)
      .some((row) => IN_FLIGHT_STATUSES.has(row.status));
    if (busy || isUnreleased(item)) {
      return [];
    }
    const files = mediaFiles.findMediaFilesByItem(item.id);
    if (files.length === 0) {
      return [{ itemId: item.id, episodeId: null, upgradeFrom: null }];
    }
    const upgradeFrom = upgradeableIndex(files, profileFor(item));
    return upgradeFrom === null ? [] : [{ itemId: item.id, episodeId: null, upgradeFrom }];
  }

  function reportUnplaced(itemId: number, file: MediaFileRow): void {
    if (!reportedSeries.has(itemId)) {
      reportedSeries.add(itemId);
      logger.info("series not wanted: a file names no known episode", {
        item: itemId,
        file: file.relativePath,
      });
    }
  }

  /** The series' files by episode; null when a file cannot be placed. */
  function episodeFiles(
    itemId: number,
    series: Series,
  ): {
    readonly linked: ReadonlyMap<number, readonly MediaFileRow[]>;
    /** Episodes whose files must be kept. */
    readonly kept: ReadonlySet<number>;
  } | null {
    const linked = new Map<number, MediaFileRow[]>();
    const kept = new Set<number>();
    for (const file of mediaFiles.findMediaFilesByItem(itemId)) {
      const links = mediaFiles.findEpisodeIds(file.id);
      const others =
        links.length === 0 ? unlinkedEpisodes(file, series) : extraEpisodes(file, series);
      if (others === null) {
        reportUnplaced(itemId, file);
        return null;
      }
      const covered = new Set([...links, ...others]);
      // An unlinked or multi-episode file counts as present and is never upgraded.
      const keep = links.length === 0 || covered.size > 1;
      for (const episodeId of covered) {
        linked.set(episodeId, [...(linked.get(episodeId) ?? []), file]);
        if (keep) {
          kept.add(episodeId);
        }
      }
    }
    return { linked, kept };
  }

  function seriesTargets(item: ItemRow, series: Series): readonly GrabTarget[] {
    const busy = coveredEpisodes(
      downloads.listDownloadsByItem(item.id).filter((row) => IN_FLIGHT_STATUSES.has(row.status)),
      series,
    );
    const files = episodeFiles(item.id, series);
    if (busy === null || files === null) {
      return [];
    }
    const today = now().toISOString().slice(0, 10);
    const profile = profileFor(item);
    const targets: GrabTarget[] = [];
    for (const episode of series.episodes) {
      const aired = episode.airDate !== null && episode.airDate !== "" && episode.airDate <= today;
      if (
        !episode.monitored ||
        !series.monitoredSeasons.has(episode.seasonId) ||
        !aired ||
        busy.has(episode.id)
      ) {
        continue;
      }
      const current = files.linked.get(episode.id);
      if (current === undefined) {
        targets.push({ itemId: item.id, episodeId: episode.id, upgradeFrom: null });
        continue;
      }
      const upgradeFrom = files.kept.has(episode.id) ? null : upgradeableIndex(current, profile);
      if (upgradeFrom !== null) {
        targets.push({ itemId: item.id, episodeId: episode.id, upgradeFrom });
      }
    }
    return targets;
  }

  /** Targets of a loaded item; `series` is given for a series only. */
  function targetsOf(item: ItemRow, series: Series | null): readonly GrabTarget[] {
    if (!item.monitor) {
      return [];
    }
    if (!belongsToLibrary(item)) {
      return [];
    }
    return series === null ? wholeItemTargets(item) : seriesTargets(item, series);
  }

  function wantedTargets(itemId: number): readonly GrabTarget[] {
    const item = library.findItemById(itemId);
    if (item === null) {
      return [];
    }
    return targetsOf(item, isByEpisode(item) ? loadSeries(library, itemId) : null);
  }

  /** What one plan needs to know about an item, loaded once. */
  function loadItem(item: ItemRow): {
    readonly series: Series | null;
    readonly targets: readonly GrabTarget[];
    /** Titles already downloaded for the item, whatever became of them. */
    readonly used: ReadonlySet<string>;
    /** Torrent hashes of those downloads, lower case. */
    readonly usedHashes: ReadonlySet<string>;
  } {
    const series = isByEpisode(item) ? loadSeries(library, item.id) : null;
    const rows = downloads.listDownloadsByItem(item.id);
    return {
      series,
      targets: targetsOf(item, series),
      used: new Set(rows.map((row) => row.releaseTitle)),
      usedHashes: new Set(rows.map((row) => row.clientId.toLowerCase())),
    };
  }

  /** Releases grouped by the wanted target each would fill. */
  function groupByTarget(
    module: LibraryModule,
    found: readonly Release[],
    context: { readonly candidates: readonly ItemRow[]; readonly matcher: ReleaseMatcher },
  ): Iterable<{ readonly item: ItemRow; readonly target: GrabTarget; readonly found: Release[] }> {
    const loaded = new Map<number, ReturnType<typeof loadItem>>();
    const groups = new Map<string, { item: ItemRow; target: GrabTarget; found: Release[] }>();
    for (const release of found) {
      const item = context.matcher.find(release, context.candidates, module);
      if (item === null) {
        continue;
      }
      const state = loaded.get(item.id) ?? loadItem(item);
      loaded.set(item.id, state);
      const hash = releaseHash(release)?.toLowerCase();
      if (state.used.has(release.title) || (hash !== undefined && state.usedHashes.has(hash))) {
        continue;
      }
      const episodeId = state.series === null ? null : episodeIdFor(state.series, release);
      const target = state.targets.find((entry) => entry.episodeId === episodeId);
      if (target === undefined) {
        continue;
      }
      const key = `${String(item.id)}:${String(episodeId)}`;
      const group = groups.get(key) ?? { item, target, found: [] };
      group.found.push(release);
      groups.set(key, group);
    }
    return groups.values();
  }

  function ageMinutes(release: Release, indexerId: number | null): number {
    const firstSeen =
      indexerId === null ? null : seenReleases.firstSeenAt(indexerId, releaseGuid(release));
    return firstSeen === null ? 0 : (now().getTime() - new Date(firstSeen).getTime()) / 60_000;
  }

  function plan(
    module: LibraryModule,
    found: readonly Release[],
    planOptions: { readonly itemId?: number } = {},
  ): GrabPlan {
    const { itemId } = planOptions;
    const candidates = findMonitoredItems(library, module).filter(
      (item) => itemId === undefined || item.id === itemId,
    );
    const blocklisted = blocklist();
    const matcher = createReleaseMatcher(music);
    // A multi-episode release could replace files of episodes that are not wanted.
    const usable = found.filter(
      (release) =>
        (release.link ?? "") !== "" &&
        !blocklisted.has(release.title) &&
        !(libraryFor(module).wantedAs === "episodes" && isMultiEpisode(release.title)),
    );
    const globalDelay = Number(settings.get("downloads.delayMinutes") ?? "0");
    const rows = indexers.enabled();
    const indexerIdFor = (name: string): number | null =>
      rows.find((row) => row.name === name)?.id ?? null;
    const grabs: PlannedGrab[] = [];
    const held: { release: Release; delayMinutes: number }[] = [];
    /** Plans the first release, with the rest as fallbacks; false without any. */
    const grab = (target: GrabTarget, inOrder: readonly Release[]): boolean => {
      const [first, ...fallbacks] = inOrder
        .slice(0, CANDIDATE_LIMIT)
        .map((release) => ({ release, indexerId: indexerIdFor(release.indexer) }));
      if (first !== undefined) {
        grabs.push({ target, ...first, fallbacks });
      }
      return first !== undefined;
    };

    for (const group of groupByTarget(module, usable, { candidates, matcher })) {
      const { item, target } = group;
      const profile = profileFor(item);
      const ranked = rankUnder(profile, group.found, { blocklisted, rows });
      const { upgradeFrom } = target;
      const acceptable = ranked.filter(
        (entry) =>
          entry.accepted &&
          (upgradeFrom === null || (entry.qualityIndex ?? upgradeFrom) < upgradeFrom),
      );
      const planned = grab(
        target,
        acceptable
          .map((entry) => entry.release)
          // A sort keeps the order of equals: a wrong year only comes last.
          .toSorted(
            (left, right) =>
              Number(matcher.yearFits(item, right)) - Number(matcher.yearFits(item, left)),
          ),
      );
      if (planned || upgradeFrom !== null) {
        continue;
      }

      // Stopgap: a below-cutoff release for a missing file, once delayed long enough.
      const stopgaps = ranked
        .filter(
          (entry) =>
            entry.reason === REASON_BELOW_CUTOFF && languageMatches(profile, entry.parsed.language),
        )
        .map((entry) => ({
          release: entry.release,
          delayMinutes: effectiveDelayMinutes(profile, entry.qualityIndex, globalDelay),
        }))
        .filter((entry) => entry.delayMinutes > 0);
      const aged = stopgaps.filter(
        (entry) =>
          ageMinutes(entry.release, indexerIdFor(entry.release.indexer)) >= entry.delayMinutes,
      );
      const stopgapPlanned = grab(
        target,
        aged.map((entry) => entry.release),
      );
      if (!stopgapPlanned && stopgaps[0] !== undefined) {
        held.push(stopgaps[0]);
      }
    }
    return { grabs, held };
  }

  function rank(itemId: number, found: readonly Release[]): readonly RankedRelease[] {
    const item = library.findItemById(itemId);
    if (item === null) {
      return [];
    }
    const matcher = createReleaseMatcher(music);
    return rankUnder(profileFor(item), found, {
      blocklisted: blocklist(),
      rows: indexers.enabled(),
    })
      .map((entry) => {
        const reason = matcher.refusal(item, entry.release);
        return reason === null ? entry : turnedDown(entry, reason);
      })
      .toSorted((left, right) => Number(right.accepted) - Number(left.accepted));
  }

  function replacement(itemId: number, replacementOptions: ReplacementOptions): Release | null {
    const { currentTitle, releases: found, excludeTitles } = replacementOptions;
    const item = library.findItemById(itemId);
    if (item === null) {
      return null;
    }
    const excluded = new Set([...blocklist(), currentTitle, ...excludeTitles]);
    const matcher = createReleaseMatcher(music);
    const ranked = rankUnder(
      profileFor(item),
      found.filter(
        (release) =>
          matcher.replaces(item, currentTitle, release) &&
          !(isByEpisode(item) && isMultiEpisode(release.title)),
      ),
      { blocklisted: excluded, rows: indexers.enabled() },
    );
    const best = ranked.find((entry) => entry.accepted && (entry.release.link ?? "") !== "");
    return best?.release ?? null;
  }

  return {
    wantedTargets,
    plan,
    rank,
    queries: (item) => createReleaseMatcher(music).queries(item),
    replacement,
  };
}
