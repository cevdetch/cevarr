/* eslint-disable import/max-dependencies -- the choice draws on library, files, downloads and releases */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { infoHashFromLink, normalizeInfoHash } from "../downloads/qbittorrent";
import type { DownloadRepository } from "../downloads/types";
import type { IndexerRegistry } from "../indexers/registry";
import type { IndexerRow, Release } from "../indexers/types";
import { findMonitoredItems, type ItemRow, type LibraryRepository } from "../library/repository";
import type { Logger } from "../logging";
import type { SeenReleases } from "../seen-releases";
import type { SettingsService } from "../settings";
import { createMusicRepository } from "../music/repository";
import { translateEpisode } from "./matcher";
import { createReleaseMatcher, type ReleaseMatcher } from "./matching";
import { namedEpisodes, parseRelease } from "./parser";
import { defaultProfileFor, effectiveDelayMinutes } from "./quality";
import { REASON_BELOW_CUTOFF, rankReleases } from "./ranking";
import type { ReleasesRepository } from "./repository";
import type { QualityProfile, RankedRelease } from "./types";
import {
  createWanted,
  type GrabTarget,
  improves,
  isByEpisode,
  loadSeries,
  type Series,
} from "./wanted";
import { isLibraryModule, libraryFor, type LibraryModule } from "../libraries";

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

/** Narrows a plan to one item, and within it to some of its episodes. */
export interface PlanOptions {
  readonly itemId?: number;
  readonly episodeIds?: ReadonlySet<number>;
}

/** One season or episode of a series. */
export interface ItemPart {
  readonly field: "season" | "episode";
  readonly id: number;
}

export interface GrabDecision {
  /** Wanted targets of one item; empty when nothing may be grabbed. */
  readonly wantedTargets: (itemId: number) => readonly GrabTarget[];
  /** Best release per wanted target, over all monitored items or only `itemId`. */
  readonly plan: (
    module: LibraryModule,
    releases: readonly Release[],
    options?: PlanOptions,
  ) => GrabPlan;
  /**
   * All releases ranked under the item's profile, for manual search. No wanted
   * check; a release that is not the album is turned down with the reason.
   * A release the profile turns down that is for something else than the item,
   * or than the asked part of it, is marked as such.
   */
  readonly rank: (
    itemId: number,
    releases: readonly Release[],
    part?: ItemPart,
  ) => readonly RankedRelease[];
  /** The releases of one episode each, by the episode of a series they name. */
  readonly releasesByEpisode: (
    itemId: number,
    releases: readonly Release[],
  ) => ReadonlyMap<number, readonly Release[]>;
  /** The episodes a release of a series holds; empty when they are not known. */
  readonly episodesOf: (itemId: number, title: string) => ReadonlySet<number>;
  /** What to search indexers for to find an item. */
  readonly queries: ReleaseMatcher["queries"];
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

/** Releases one planned grab may try. */
const CANDIDATE_LIMIT = 3;

function isMultiEpisode(title: string): boolean {
  return (namedEpisodes(title)?.episodes.length ?? 0) > 1;
}

function episodeIdFor(series: Series, title: string): number | null {
  const { season, episode } = parseRelease(title);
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

/** The torrent hash a release announces, or null. */
function releaseHash(release: Release): string | null {
  const announced = release.infohash ?? "";
  return announced === "" ? infoHashFromLink(release.link ?? "") : normalizeInfoHash(announced);
}

/** The guid under which a release is recorded in seen_releases. */
export function releaseGuid(release: Release): string {
  return release.guid ?? release.infohash ?? release.title;
}

/** Refused for being something else, which no override changes; a blocked release stays blocked. */
function turnedDown(entry: RankedRelease, reason: string): RankedRelease {
  return entry.refusal === "blocklisted"
    ? entry
    : { ...entry, accepted: false, reason, refusal: "otherItem" };
}

/** The episodes a season pack or an episode release holds; empty when any of them is unknown. */
function episodesHeld(series: Series, title: string): Series["episodes"] {
  const named = namedEpisodes(title);
  if (named === null) {
    return [];
  }
  const { season, episodes } = named;
  if (episodes.length === 0) {
    const byTvdb = series.episodes.filter((episode) => episode.tvdbSeasonNumber === season);
    return byTvdb.length > 0
      ? byTvdb
      : series.episodes.filter((episode) => series.seasonNumbers.get(episode.seasonId) === season);
  }
  const held = episodes.flatMap(
    (number) =>
      translateEpisode({
        episodes: series.episodes,
        seasonNumbers: series.seasonNumbers,
        releaseSeason: season,
        releaseEpisode: number,
      }) ?? [],
  );
  return held.length === episodes.length ? held : [];
}

/** Whether a release is for the part of the series, or for the series at all without one. */
function fitsSeries(series: Series, title: string, part: ItemPart | undefined): boolean {
  const held = episodesHeld(series, title);
  if (part === undefined) {
    return held.length > 0;
  }
  if (part.field === "episode") {
    return held.some((episode) => episode.id === part.id);
  }
  // A pack may reach into another library season; named episodes may not.
  const inSeason = held.filter((episode) => episode.seasonId === part.id);
  return (
    inSeason.length > 0 &&
    (namedEpisodes(title)?.episodes.length === 0 || inSeason.length === held.length)
  );
}

export function createGrabDecision(options: GrabDecisionOptions): GrabDecision {
  const { db, library, releases, downloads, indexers, seenReleases, settings, logger } = options;
  const now = options.now ?? ((): Date => new Date());
  const wanted = createWanted({ db, settings, now, logger });
  const music = createMusicRepository(db);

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
    item: ItemRow,
    found: readonly Release[],
    ranking: { readonly blocklisted: Set<string>; readonly rows: readonly IndexerRow[] },
  ): readonly RankedRelease[] {
    return rankReleases(found, {
      profile: profileFor(item),
      originalLanguage: item.originalLanguage,
      blocklistedTitles: ranking.blocklisted,
      indexerPriority: (name) => ranking.rows.find((row) => row.name === name)?.priority ?? 0,
      now,
    });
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
      targets: wanted.targets(item.id),
      used: new Set(rows.map((row) => row.releaseTitle)),
      usedHashes: new Set(rows.map((row) => row.clientId.toLowerCase())),
    };
  }

  /** Releases grouped by the wanted target each would fill. */
  function groupByTarget(
    module: LibraryModule,
    found: readonly Release[],
    context: {
      readonly candidates: readonly ItemRow[];
      readonly matcher: ReleaseMatcher;
      readonly episodeIds: ReadonlySet<number> | undefined;
    },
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
      const episodeId = state.series === null ? null : episodeIdFor(state.series, release.title);
      const target = state.targets.find((entry) => entry.episodeId === episodeId);
      if (target === undefined || context.episodeIds?.has(target.episodeId ?? 0) === false) {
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
    planOptions: PlanOptions = {},
  ): GrabPlan {
    const { itemId } = planOptions;
    const candidates = findMonitoredItems(library, module).filter(
      (item) => itemId === undefined || item.id === itemId,
    );
    const blocklisted = blocklist();
    const matcher = createReleaseMatcher({ music, library, releases });
    // Several searches for one item find the same release more than once.
    const unique = new Map(
      found.map((release) => [JSON.stringify([release.indexer, releaseGuid(release)]), release]),
    );
    // A multi-episode release could replace files of episodes that are not wanted.
    const usable = [...unique.values()].filter(
      (release) =>
        (release.link ?? "") !== "" &&
        !blocklisted.has(release.title) &&
        !(libraryFor(module).wantedAs === "episodes" && isMultiEpisode(release.title)),
    );
    const { delayMinutes: globalDelay } = readCoreSettings(settings);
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

    const scope = { candidates, matcher, episodeIds: planOptions.episodeIds };
    for (const group of groupByTarget(module, usable, scope)) {
      const { item, target } = group;
      const profile = profileFor(item);
      const ranked = rankUnder(item, group.found, { blocklisted, rows });
      const acceptable = ranked.filter(
        (entry) => entry.accepted && improves(entry, target, profile),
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
      if (planned || target.upgradeFrom !== null) {
        continue;
      }

      // Stopgap: a below-cutoff release for a missing file, once delayed long enough.
      const stopgaps = ranked
        .filter((entry) => entry.reason === REASON_BELOW_CUTOFF && entry.audio !== null)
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

  function rank(
    itemId: number,
    found: readonly Release[],
    part?: ItemPart,
  ): readonly RankedRelease[] {
    const item = library.findItemById(itemId);
    if (item === null) {
      return [];
    }
    const matcher = createReleaseMatcher({ music, library, releases });
    const series = isByEpisode(item) ? loadSeries(library, item.id) : null;
    const isItem = (release: Release): boolean =>
      matcher.names(item, release) && (series === null || fitsSeries(series, release.title, part));
    const video = isLibraryModule(item.module) && libraryFor(item.module).media === "video";
    return rankUnder(item, found, {
      blocklisted: blocklist(),
      rows: indexers.enabled(),
    })
      .map((entry): RankedRelease => {
        const reason = matcher.refusal(item, entry.release);
        if (reason !== null) {
          return turnedDown(entry, reason);
        }
        const elsewhere =
          video && entry.refusal === "profile" && !isItem(entry.release) ? entry.reason : null;
        return elsewhere === null ? entry : turnedDown(entry, elsewhere);
      })
      .toSorted((left, right) => Number(right.accepted) - Number(left.accepted));
  }

  function releasesByEpisode(
    itemId: number,
    found: readonly Release[],
  ): ReadonlyMap<number, readonly Release[]> {
    const byEpisode = new Map<number, Release[]>();
    const item = library.findItemById(itemId);
    if (item === null || !isByEpisode(item) || !isLibraryModule(item.module)) {
      return byEpisode;
    }
    const series = loadSeries(library, itemId);
    const matcher = createReleaseMatcher({ music, library, releases });
    for (const release of found) {
      if (isMultiEpisode(release.title) || matcher.find(release, [item], item.module) === null) {
        continue;
      }
      const episodeId = episodeIdFor(series, release.title);
      if (episodeId !== null) {
        byEpisode.set(episodeId, [...(byEpisode.get(episodeId) ?? []), release]);
      }
    }
    return byEpisode;
  }

  function episodesOf(itemId: number, title: string): ReadonlySet<number> {
    const item = library.findItemById(itemId);
    return new Set(
      item === null || !isByEpisode(item)
        ? []
        : episodesHeld(loadSeries(library, itemId), title).map((episode) => episode.id),
    );
  }

  function replacement(itemId: number, replacementOptions: ReplacementOptions): Release | null {
    const { currentTitle, releases: found, excludeTitles } = replacementOptions;
    const item = library.findItemById(itemId);
    if (item === null) {
      return null;
    }
    const excluded = new Set([...blocklist(), currentTitle, ...excludeTitles]);
    const matcher = createReleaseMatcher({ music, library, releases });
    const ranked = rankUnder(
      item,
      found.filter(
        (release) =>
          matcher.replaces(item, currentTitle, release) &&
          !(isByEpisode(item) && isMultiEpisode(release.title)),
      ),
      { blocklisted: excluded, rows: indexers.enabled() },
    );
    // A failed upgrade has a file that the stand-in must improve on as well.
    const profile = profileFor(item);
    const episodeId = isByEpisode(item)
      ? episodeIdFor(loadSeries(library, item.id), currentTitle)
      : null;
    const target = wanted.targets(item.id).find((entry) => entry.episodeId === episodeId);
    const best = ranked.find(
      (entry) =>
        entry.accepted &&
        (entry.release.link ?? "") !== "" &&
        (target === undefined || improves(entry, target, profile)),
    );
    return best?.release ?? null;
  }

  return {
    wantedTargets: wanted.targets,
    plan,
    rank,
    releasesByEpisode,
    episodesOf,
    queries: (item, about) =>
      createReleaseMatcher({ music, library, releases }).queries(item, about),
    replacement,
  };
}
