/* eslint-disable import/max-dependencies -- the choice draws on library, files, downloads and releases */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { todayFor } from "../day";
import { infoHashFromLink, normalizeInfoHash } from "../downloads/qbittorrent";
import type { DownloadRepository } from "../downloads/types";
import type { IndexerRegistry } from "../indexers/registry";
import type { IndexerRow, Release } from "../indexers/types";
import { findMonitoredItems } from "../library/repository";
import type { ItemRow, LibraryRepository } from "../library/repository";
import type { Logger } from "../logging";
import type { SeenReleases } from "../seen-releases";
import type { SettingsService } from "../settings";
import { createMusicRepository } from "../music/repository";
import { createReleaseMatcher } from "./matching";
import type { ReleaseMatcher } from "./matching";
import { createBooksRepository } from "../books/repository";
import { episodeIdFor, findNumbered, numberedEpisodes, seasonsSpanned } from "./numbered-episodes";
import type { NumberedEpisodes } from "./numbered-episodes";
import { namedEpisodes, parseRelease } from "./parser";
import { defaultProfileFor, effectiveDelayMinutes } from "./quality";
import { rankReleases, REASON_BELOW_CUTOFF, REASON_NO_QUALITY } from "./ranking";
import { REASON_NO_FORMAT } from "./books/match";
import type { ReleasesRepository } from "./repository";
import { hasSizeLimit, minutesAired } from "./size-limits";
import type { QualityProfile, RankedRelease } from "./types";
import { createWanted, improves, isByEpisode, loadSeries } from "./wanted";
import type { GrabTarget, Series } from "./wanted";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";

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
  readonly plan: (module: LibraryModule, releases: readonly Release[], options?: PlanOptions) => GrabPlan;
  /**
   * All releases ranked under the item's profile, for manual search. No wanted
   * check. A release for another title, or for another season or episode than
   * the asked one, is turned down whatever its quality.
   */
  readonly rank: (itemId: number, releases: readonly Release[], part?: ItemPart) => readonly RankedRelease[];
  /** The releases of one episode each, by the episode of a series they name. */
  readonly releasesByEpisode: (itemId: number, releases: readonly Release[]) => ReadonlyMap<number, readonly Release[]>;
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

/** The torrent hash a release announces, or null. */
function releaseHash(release: Release): string | null {
  const announced = release.infohash ?? "";
  return announced === "" ? infoHashFromLink(release.link ?? "") : normalizeInfoHash(announced);
}

/** The guid under which a release is recorded in seen_releases. */
export function releaseGuid(release: Release): string {
  return release.guid ?? release.infohash ?? release.title;
}

/** False for a film release dated more than a year from the film. */
function yearNear(item: ItemRow, release: Release): boolean {
  const { year } = parseRelease(release.title);
  return item.module !== "movies" || item.year === null || year === null || Math.abs(year - item.year) <= 1;
}

/**
 * Refused for being something else, which no override changes unless it cannot
 * be told; a blocked release stays blocked.
 */
function turnedDown(
  entry: RankedRelease,
  reason: string,
  refusal: "otherItem" | "unsureTitle" = "otherItem",
): RankedRelease {
  return entry.refusal === "blocklisted" ? entry : { ...entry, accepted: false, reason, refusal };
}

/** The episodes of a season, by TVDB numbering where the series has it. */
function seasonEpisodes(series: Series, season: number): Series["episodes"] {
  const byTvdb = series.episodes.filter((episode) => episode.tvdbSeasonNumber === season);
  return byTvdb.length > 0
    ? byTvdb
    : series.episodes.filter((episode) => series.seasonNumbers.get(episode.seasonId) === season);
}

/** The episodes a season pack or an episode release holds; empty when any of them is unknown. */
function episodesHeld(series: Series, named: NumberedEpisodes | null): Series["episodes"] {
  if (named === null) {
    return [];
  }
  const { season, episodes } = named;
  if (season !== null && episodes.length === 0) {
    return seasonEpisodes(series, season);
  }
  const held = episodes.flatMap((number) => findNumbered(series, season, number) ?? []);
  return held.length === episodes.length ? held : [];
}

/** What a release title names, with "Season.2" read as "Season 2". */
function namedIn(series: Series, title: string): NumberedEpisodes | null {
  return numberedEpisodes(title, series.counted) ?? namedEpisodes(title.replaceAll(/[._]+/gu, " "));
}

/** The episodes a release holds, a span of seasons included; empty when not known. */
export function contentsOf(series: Series, title: string): Series["episodes"] {
  const span = seasonsSpanned(title, series.counted);
  if (span === null) {
    return episodesHeld(series, namedIn(series, title));
  }
  const [first, last] = span;
  return Array.from({ length: last - first + 1 }, (_, index) => seasonEpisodes(series, first + index)).flat();
}

/**
 * Whether a release is for the season or episode asked for; null when its name
 * tells neither.
 */
function fitsPart(series: Series, title: string, part: ItemPart): boolean | null {
  const asked = series.episodes.filter(
    (episode) => (part.field === "episode" ? episode.id : episode.seasonId) === part.id,
  );
  const isAsked = (episode: Series["episodes"][number] | null): boolean =>
    episode !== null && asked.some((entry) => entry.id === episode.id);
  const span = seasonsSpanned(title, series.counted);
  if (span !== null) {
    const [first, last] = span;
    return asked
      .flatMap((episode) => [episode.tvdbSeasonNumber, series.seasonNumbers.get(episode.seasonId)])
      .some((season) => typeof season === "number" && season >= first && season <= last);
  }
  const named = namedIn(series, title);
  if (named === null) {
    return null;
  }
  if (named.episodes.length === 0) {
    return episodesHeld(series, named).some((episode) => isAsked(episode));
  }
  return named.episodes.some((number) => isAsked(findNumbered(series, named.season, number)));
}

/** Whether two releases of a series with absolute numbers hold the same; null when neither says what. */
function holdsTheSame(series: Series, current: string, other: string): boolean | null {
  const [held, inOther] = [current, other].map((title) => {
    const known = contentsOf(series, title).map(({ id }) => id);
    return JSON.stringify(known.length > 0 ? known : namedIn(series, title));
  });
  return held === inOther && held === "null" ? null : held === inOther;
}

/** Lifts a refusal that does not hold for the item. */
type Allowed = (entry: RankedRelease) => RankedRelease;

/** A release as a search for one season or episode sees it. */
function forPart(
  series: Series,
  entry: RankedRelease,
  { part, allowed }: { readonly part: ItemPart; readonly allowed: Allowed },
): RankedRelease {
  const fits = fitsPart(series, entry.release.title, part);
  if (fits === false) {
    return turnedDown(entry, `Another ${part.field}`);
  }
  // A name that tells no episode is not offered against the profile for one.
  return fits === null && entry.refusal === "profile" ? turnedDown(entry, entry.reason ?? "") : allowed(entry);
}

/** Allowed by the profile in all but the cutoff. */
function isBelowCutoff({ reason, audio }: RankedRelease): boolean {
  return reason === REASON_BELOW_CUTOFF && audio !== null;
}

/** A sort keeps the order of equals: a wrong year only comes last. */
function yearFirst(matcher: ReleaseMatcher, item: ItemRow, found: readonly Release[]): readonly Release[] {
  return found.toSorted((left, right) => Number(matcher.yearFits(item, right)) - Number(matcher.yearFits(item, left)));
}

export function createGrabDecision(options: GrabDecisionOptions): GrabDecision {
  const { db, library, releases, downloads, indexers, seenReleases, settings, logger } = options;
  const now = options.now ?? ((): Date => new Date());
  const wanted = createWanted({ db, settings, now, logger });
  const music = createMusicRepository(db);
  const books = createBooksRepository(db);

  function profileFor(item: ItemRow): QualityProfile {
    return (
      releases.findItemQualityProfile(item.id) ?? defaultProfileFor(isLibraryModule(item.module) ? item.module : "tv")
    );
  }

  function blocklist(): Set<string> {
    return new Set(releases.listBlocklist().map((row) => row.release_title));
  }

  /** How long what a release of the item holds plays; nothing is read for a profile without size limits. */
  function minutesFor(item: ItemRow, { sizeLimits }: QualityProfile): (title: string) => number | null {
    if (!hasSizeLimit(sizeLimits)) {
      return () => null;
    }
    if (!isByEpisode(item)) {
      const minutes = library.findMovieRuntime(item.id);
      return () => minutes;
    }
    const series = loadSeries(library, item.id);
    const today = todayFor(settings, now());
    return (title) => minutesAired(contentsOf(series, title), today);
  }

  function rankUnder(
    item: ItemRow,
    found: readonly Release[],
    ranking: { readonly blocklisted: Set<string>; readonly rows: readonly IndexerRow[] },
  ): readonly RankedRelease[] {
    const profile = profileFor(item);
    return rankReleases(found, {
      profile,
      minutesOf: minutesFor(item, profile),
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
    /** Titles already downloaded for the item, except those whose imported files are gone. */
    readonly used: ReadonlySet<string>;
    /** Torrent hashes of those downloads, lower case. */
    readonly usedHashes: ReadonlySet<string>;
  } {
    const series = isByEpisode(item) ? loadSeries(library, item.id) : null;
    const lost = downloads.lostImports(item.id);
    const rows = downloads.listDownloadsByItem(item.id).filter((row) => !lost.has(row.id));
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
    const firstSeen = indexerId === null ? null : seenReleases.firstSeenAt(indexerId, releaseGuid(release));
    return firstSeen === null ? 0 : (now().getTime() - new Date(firstSeen).getTime()) / 60_000;
  }

  /** Allowed releases below the cutoff, best first: those to take now, else one to wait for. */
  function belowCutoff(
    ranked: readonly RankedRelease[],
    {
      profile,
      globalDelay,
      rows,
    }: {
      readonly profile: QualityProfile;
      readonly globalDelay: number;
      readonly rows: readonly IndexerRow[];
    },
  ): {
    readonly ready: readonly Release[];
    readonly waiting: GrabPlan["held"][number] | undefined;
  } {
    const found = ranked
      .filter((entry) => isBelowCutoff(entry))
      .map(({ release, qualityIndex }) => ({
        release,
        delayMinutes: effectiveDelayMinutes(profile, qualityIndex, globalDelay),
      }));
    const ready = found.filter(({ release, delayMinutes }) => {
      const indexerId = rows.find((row) => row.name === release.indexer)?.id ?? null;
      return delayMinutes === 0 || ageMinutes(release, indexerId) >= delayMinutes;
    });
    return {
      ready: ready.map((entry) => entry.release),
      waiting: ready.length === 0 ? found[0] : undefined,
    };
  }

  /** Whether what is asked for, or anything the release holds of a series, has no file. */
  function lacksFile(
    item: ItemRow,
    series: Series | null,
    { title, part }: { readonly title: string; readonly part: ItemPart | undefined },
  ): boolean {
    const states = wanted.releaseStates([item.id], todayFor(settings, now()));
    if (series === null) {
      const state = states.items.get(item.id);
      return state !== undefined && state !== "have";
    }
    const ids = part?.field === "episode" ? [part.id] : contentsOf(series, title).map(({ id }) => id);
    return ids.some((id) => {
      const state = states.episodes.get(id);
      return state !== undefined && state !== "have";
    });
  }

  function plan(module: LibraryModule, found: readonly Release[], planOptions: PlanOptions = {}): GrabPlan {
    const { itemId } = planOptions;
    const candidates = findMonitoredItems(library, module).filter((item) => itemId === undefined || item.id === itemId);
    const blocklisted = blocklist();
    const matcher = createReleaseMatcher({ music, books, library, releases });
    // Several searches for one item find the same release more than once.
    const unique = new Map(found.map((release) => [JSON.stringify([release.indexer, releaseGuid(release)]), release]));
    // A multi-episode release could replace files of episodes that are not wanted.
    const usable = [...unique.values()].filter(
      (release) =>
        (release.link ?? "") !== "" &&
        !blocklisted.has(release.title) &&
        !(libraryFor(module).wantedAs === "episodes" && isMultiEpisode(release.title)),
    );
    const { delayMinutes: globalDelay } = readCoreSettings(settings);
    const rows = indexers.enabled();
    const indexerIdFor = (name: string): number | null => rows.find((row) => row.name === name)?.id ?? null;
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
      const acceptable = ranked.filter((entry) => entry.accepted && improves(entry, target, profile));
      const planned = grab(
        target,
        yearFirst(
          matcher,
          item,
          acceptable.map((entry) => entry.release),
        ),
      );
      if (planned || target.upgradeFrom !== null) {
        continue;
      }

      // Nothing on disk: a release below the cutoff, once any delay has passed.
      const { ready, waiting } = belowCutoff(ranked, { profile, globalDelay, rows });
      const stopgapPlanned = grab(target, yearFirst(matcher, item, ready));
      if (!stopgapPlanned && waiting !== undefined) {
        held.push(waiting);
      }
    }
    return { grabs, held };
  }

  function rank(itemId: number, found: readonly Release[], part?: ItemPart): readonly RankedRelease[] {
    const item = library.findItemById(itemId);
    if (item === null) {
      return [];
    }
    const matcher = createReleaseMatcher({ music, books, library, releases });
    const series = isByEpisode(item) ? loadSeries(library, item.id) : null;
    /** Below the cutoff is no reason to refuse what there is no file of. */
    const allowed = (entry: RankedRelease): RankedRelease =>
      isBelowCutoff(entry) && lacksFile(item, series, { title: entry.release.title, part })
        ? { ...entry, accepted: true, reason: null, refusal: null }
        : entry;
    return rankUnder(item, found, {
      blocklisted: blocklist(),
      rows: indexers.enabled(),
    })
      .map((entry): RankedRelease => {
        const refusal = matcher.refusal(item, entry.release);
        if (refusal !== null && !refusal.unsure) {
          return turnedDown(entry, refusal.reason);
        }
        const judged =
          series === null || part === undefined ? allowed(entry) : forPart(series, entry, { part, allowed });
        if (refusal === null || judged.refusal === "otherItem") {
          return judged;
        }
        // The profile's own reason counts as well, as both can be overridden, unless it says
        // the same again.
        const repeated = refusal.reason === REASON_NO_FORMAT && judged.reason === REASON_NO_QUALITY;
        return turnedDown(
          judged,
          [refusal.reason, judged.refusal === "profile" && !repeated ? judged.reason : null]
            .filter((reason) => reason !== null)
            .join("; "),
          "unsureTitle",
        );
      })
      .toSorted(
        (left, right) =>
          Number(right.accepted) - Number(left.accepted) ||
          Number(yearNear(item, right.release)) - Number(yearNear(item, left.release)),
      );
  }

  function releasesByEpisode(itemId: number, found: readonly Release[]): ReadonlyMap<number, readonly Release[]> {
    const byEpisode = new Map<number, Release[]>();
    const item = library.findItemById(itemId);
    if (item === null || !isByEpisode(item) || !isLibraryModule(item.module)) {
      return byEpisode;
    }
    const series = loadSeries(library, itemId);
    const matcher = createReleaseMatcher({ music, books, library, releases });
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
    if (item === null || !isByEpisode(item)) {
      return new Set();
    }
    const series = loadSeries(library, itemId);
    return new Set(episodesHeld(series, numberedEpisodes(title, series.counted)).map((episode) => episode.id));
  }

  function replacement(itemId: number, replacementOptions: ReplacementOptions): Release | null {
    const { currentTitle, releases: found, excludeTitles } = replacementOptions;
    const item = library.findItemById(itemId);
    if (item === null) {
      return null;
    }
    const excluded = new Set([...blocklist(), currentTitle, ...excludeTitles]);
    const matcher = createReleaseMatcher({ music, books, library, releases });
    const series = isByEpisode(item) ? loadSeries(library, item.id) : null;
    const standsIn = (release: Release): boolean => {
      const same = series?.counted ? holdsTheSame(series, currentTitle, release.title) : null;
      return same === null ? matcher.replaces(item, currentTitle, release) : same && matcher.names(item, release);
    };
    const ranked = rankUnder(
      item,
      found.filter((release) => !(series !== null && isMultiEpisode(release.title)) && standsIn(release)),
      { blocklisted: excluded, rows: indexers.enabled() },
    );
    // A failed upgrade has a file that the stand-in must improve on as well.
    const profile = profileFor(item);
    const episodeId = series === null ? null : episodeIdFor(series, currentTitle);
    const target = wanted.targets(item.id).find((entry) => entry.episodeId === episodeId);
    const linked = ranked.filter((entry) => (entry.release.link ?? "") !== "");
    const best = linked.find((entry) => entry.accepted && (target === undefined || improves(entry, target, profile)));
    if (best !== undefined) {
      return best.release;
    }
    if (target?.upgradeFrom !== null) {
      return null;
    }
    const { delayMinutes: globalDelay } = readCoreSettings(settings);
    const { ready } = belowCutoff(linked, { profile, globalDelay, rows: indexers.enabled() });
    return ready[0] ?? null;
  }

  return {
    wantedTargets: wanted.targets,
    plan,
    rank,
    releasesByEpisode,
    episodesOf,
    queries: (item, about) => createReleaseMatcher({ music, books, library, releases }).queries(item, about),
    replacement,
  };
}
