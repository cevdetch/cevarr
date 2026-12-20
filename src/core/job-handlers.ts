import type { JobHandlerDeps } from "./modules";
import type { Release } from "./indexers/types";
import type { ItemRow } from "./library/repository";
import type { QualityProfile, RankedRelease } from "./releases/types";
import { matchRelease, resolveEpisode } from "./releases/matcher";
import { parseRelease } from "./releases/parser";
import { REASON_BELOW_CUTOFF, rankRelease } from "./releases/ranking";
import { defaultMovieProfile, defaultTvProfile, effectiveDelayMinutes } from "./releases/quality";

export type JobModule = "tv" | "movies";

export interface RssSyncStats {
  readonly indexersPolled: number;
  readonly releasesSeen: number;
  readonly newReleases: number;
  readonly grabbed: number;
  readonly delayed: number;
  readonly skippedSeen: number;
}

export interface BacklogStats {
  readonly itemsSearched: number;
  readonly releasesFound: number;
  readonly grabbed: number;
  readonly delayed: number;
}

export interface MetadataRefreshStats {
  readonly itemsRefreshed: number;
}

export interface JobHandlers {
  readonly rssSync: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly backlogSearch: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly metadataRefresh: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly indexersHealth: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly sessionsCleanup: (
    context: JobHandlerDeps,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  readonly jobsCleanup: (
    context: JobHandlerDeps,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

function itemType(module: JobModule): string {
  return module === "tv" ? "series" : "movie";
}

function profileFor(context: JobHandlerDeps, item: ItemRow, module: JobModule): QualityProfile {
  return (
    context.releases.findItemQualityProfile(item.id) ??
    (module === "tv" ? defaultTvProfile() : defaultMovieProfile())
  );
}

function indexerIdFor(context: JobHandlerDeps, indexerName: string): number | null {
  return context.indexers.enabled().find((row) => row.name === indexerName)?.id ?? null;
}

function globalDelayMinutes(context: JobHandlerDeps): number {
  return Number(context.settings.get("downloads.delayMinutes") ?? "0");
}

/**
 * Delay state for a below-cutoff release: "held" while under its effective
 * delay, "aged" once it may be grabbed as a stopgap, null when no delay
 * applies. RSS uses this both to re-check held releases instead of skipping
 * them as seen, and to decide the grab.
 */
function belowCutoffDelayState(options: {
  readonly context: JobHandlerDeps;
  readonly profile: QualityProfile;
  readonly ranked: RankedRelease;
  readonly indexerId: number;
  readonly guid: string;
}): "held" | "aged" | null {
  const { context, profile, ranked, indexerId, guid } = options;
  if (ranked.reason !== REASON_BELOW_CUTOFF) {
    return null;
  }
  const delayMinutes = effectiveDelayMinutes(
    profile,
    ranked.qualityIndex,
    globalDelayMinutes(context),
  );
  if (delayMinutes <= 0) {
    return null;
  }
  const firstSeen = context.seenReleases.firstSeenAt(indexerId, guid);
  const ageMs = firstSeen === null ? 0 : Date.now() - new Date(firstSeen).getTime();
  return ageMs >= delayMinutes * 60_000 ? "aged" : "held";
}

function findRssMatch(options: {
  readonly context: JobHandlerDeps;
  readonly module: JobModule;
  readonly release: Release;
}): ItemRow | null {
  const { context, module, release } = options;
  const monitoredItems = context.library.findItems({
    module,
    type: itemType(module),
    monitor: true,
    limit: 1000,
    offset: 0,
  }).items;
  return matchRelease(release, monitoredItems, module);
}

/**
 * Resolve a TV release's (TVDB-numbered) coordinates to the stored library
 * episode, applying the numbering overlay. Movies and series with no
 * matching episode return null (identity fallback handled downstream).
 */
function episodeIdForRelease(options: {
  readonly context: JobHandlerDeps;
  readonly module: JobModule;
  readonly itemId: number;
  readonly release: Release;
}): number | null {
  const { context, module, itemId, release } = options;
  if (module !== "tv") {
    return null;
  }
  const parsed = parseRelease(release.title);
  if (parsed.season === null || parsed.episode === null) {
    return null;
  }
  const episodes = context.library.findEpisodesBySeries(itemId);
  const seasonNumbers = new Map(
    context.library.findSeasonsBySeries(itemId).map((season) => [season.id, season.seasonNumber]),
  );
  return (
    resolveEpisode({
      episodes,
      seasonNumbers,
      releaseSeason: parsed.season,
      releaseEpisode: parsed.episode,
    })?.id ?? null
  );
}

async function grabRelease(
  context: JobHandlerDeps,
  module: JobModule,
  target: { readonly itemId: number; readonly release: Release },
): Promise<boolean> {
  const { itemId, release } = target;
  if ((release.link ?? "") === "") {
    return false;
  }
  try {
    await context.downloadsService.grab({
      itemId,
      releaseTitle: release.title,
      link: release.link ?? "",
      indexerId: indexerIdFor(context, release.indexer),
      episodeId: episodeIdForRelease({ context, module, itemId, release }),
    });
    return true;
  } catch (error) {
    context.logger.error(`${module} grab failed`, {
      item: itemId,
      title: release.title,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function rssSync(
  context: JobHandlerDeps,
  module: JobModule,
): Promise<Record<string, unknown>> {
  const { indexers, releases, library, seenReleases, logger } = context;
  let indexersPolled = 0;
  let releasesSeen = 0;
  let newReleases = 0;
  let grabbed = 0;
  let delayed = 0;
  let skippedSeen = 0;

  const enabledIndexers = indexers.enabled();
  indexersPolled = enabledIndexers.length;

  const blocklist = new Set(releases.listBlocklist().map((row) => row.release_title));
  const indexerPriority = (indexer: string): number => {
    const row = indexers.enabled().find((candidate) => candidate.name === indexer);
    return row === undefined ? 0 : row.priority;
  };

  const monitoredItems = library.findItems({
    module,
    type: itemType(module),
    monitor: true,
    limit: 1000,
    offset: 0,
  }).items;

  for (const indexer of enabledIndexers) {
    const adapter = indexers.adapterFor(indexer.id);
    if (adapter === undefined || !adapter.supports(module)) {
      continue;
    }
    let feed: Release[] = [];
    try {
      feed = await adapter.rssFeed({ query: undefined });
    } catch (error) {
      logger.error("rss feed failed", {
        indexer: indexer.id,
        name: indexer.name,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    for (const release of feed) {
      releasesSeen += 1;
      const guid = release.guid ?? release.infohash ?? release.title;
      if (guid === null) {
        continue;
      }

      // A below-cutoff release held by a stopgap delay stays re-checkable:
      // it was marked seen when first encountered, so don't skip it for
      // good — fall through and let the delay check decide below.
      const alreadySeen = seenReleases.has(indexer.id, guid);
      if (alreadySeen) {
        const priorMatch = findRssMatch({ context, module, release });
        if (priorMatch === null) {
          skippedSeen += 1;
          continue;
        }
        {
          const priorProfile = profileFor(context, priorMatch, module);
          const priorRanked = rankRelease(release, {
            profile: priorProfile,
            blocklistedTitles: blocklist,
            indexerPriority,
            now: () => new Date(),
          });
          const priorState = belowCutoffDelayState({
            context,
            profile: priorProfile,
            ranked: priorRanked,
            indexerId: indexer.id,
            guid,
          });
          if (priorState === null) {
            skippedSeen += 1;
            continue;
          }
        }
      }

      if (blocklist.has(release.title)) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      let matchedItem: ItemRow | null = null;
      matchedItem = matchRelease(release, monitoredItems, module);

      if (matchedItem === null) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      if (matchedItem.status === "available" || matchedItem.status === "downloading") {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      const profile = profileFor(context, matchedItem, module);
      const ranked = rankRelease(release, {
        profile,
        blocklistedTitles: blocklist,
        indexerPriority,
        now: () => new Date(),
      });

      if (!ranked.accepted) {
        const state = belowCutoffDelayState({
          context,
          profile,
          ranked,
          indexerId: indexer.id,
          guid,
        });
        if (state === "held") {
          delayed += 1;
        } else if (
          state === "aged" &&
          (await grabRelease(context, module, { itemId: matchedItem.id, release }))
        ) {
          grabbed += 1;
          newReleases += 1;
        }
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      if (await grabRelease(context, module, { itemId: matchedItem.id, release })) {
        grabbed += 1;
      }
      seenReleases.mark(indexer.id, guid);
      newReleases += 1;
    }
  }

  return { indexersPolled, releasesSeen, newReleases, grabbed, delayed, skippedSeen };
}

async function backlogSearch(
  context: JobHandlerDeps,
  module: JobModule,
): Promise<Record<string, unknown>> {
  const { indexers, releases, library, logger, seenReleases } = context;
  let itemsSearched = 0;
  let releasesFound = 0;
  let grabbed = 0;
  let delayed = 0;

  const wantedItems = library.findItems({
    module,
    type: itemType(module),
    status: "wanted",
    limit: 50,
    offset: 0,
  }).items;

  const blocklist = new Set(releases.listBlocklist().map((row) => row.release_title));
  const indexerPriority = (indexer: string): number => {
    const row = indexers.enabled().find((candidate) => candidate.name === indexer);
    return row === undefined ? 0 : row.priority;
  };

  for (const item of wantedItems) {
    itemsSearched += 1;
    let found: Release[] = [];
    try {
      found = await indexers.search({
        query: item.title,
        mediaType: module,
      });
    } catch (error) {
      logger.error("backlog search failed", {
        item: item.id,
        title: item.title,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    if (module === "movies") {
      found = found.filter((release) => matchRelease(release, [item], "movies") !== null);
    }
    releasesFound += found.length;

    // Start the delay clock on every candidate, even rejected ones, so a
    // below-cutoff stopgap ages from its first backlog sighting.
    for (const release of found) {
      const indexerId = indexerIdFor(context, release.indexer);
      if (indexerId !== null) {
        seenReleases.mark(indexerId, release.guid ?? release.infohash ?? release.title);
      }
    }

    const profile = profileFor(context, item, module);
    const rankedAll = found.map((release) =>
      rankRelease(release, {
        profile,
        blocklistedTitles: blocklist,
        indexerPriority,
        now: () => new Date(),
      }),
    );
    const ranked = rankedAll.filter((entry) => entry.accepted);

    const best = ranked.at(0);
    if (best !== undefined) {
      if (await grabRelease(context, module, { itemId: item.id, release: best.release })) {
        grabbed += 1;
      }
      continue;
    }

    // No accepted release: a below-cutoff one may be held by its delay.
    const fallback = rankedAll.find((entry) => entry.reason === REASON_BELOW_CUTOFF);
    if (fallback !== undefined) {
      const indexerId = indexerIdFor(context, fallback.release.indexer);
      const guid = fallback.release.guid ?? fallback.release.infohash ?? fallback.release.title;
      const state =
        indexerId === null
          ? null
          : belowCutoffDelayState({ context, profile, ranked: fallback, indexerId, guid });
      if (state === "held") {
        delayed += 1;
      } else if (
        state === "aged" &&
        (await grabRelease(context, module, { itemId: item.id, release: fallback.release }))
      ) {
        grabbed += 1;
      }
    }
  }

  return { itemsSearched, releasesFound, grabbed, delayed };
}

function yearOf(date: string | null): number | null {
  if (date === null || date.length < 4) {
    return null;
  }
  const year = Number(date.slice(0, 4));
  return Number.isInteger(year) ? year : null;
}

async function metadataRefresh(
  context: JobHandlerDeps,
  module: JobModule,
): Promise<Record<string, unknown>> {
  const { library, metadata, logger } = context;
  let itemsRefreshed = 0;

  const { items } = library.findItems({
    module,
    type: itemType(module),
    limit: 1000,
    offset: 0,
  });

  for (const item of items) {
    try {
      if (module === "movies") {
        const details = await metadata.getMovie(item.providerId);
        library.upsertItem({
          module: item.module,
          type: item.type,
          title: details.title,
          sortTitle: details.title,
          year: details.year,
          overview: details.overview,
          posterPath: details.posterPath ?? "",
          provider: item.provider,
          providerId: item.providerId,
          monitor: item.monitor,
          rootFolderId: item.rootFolderId,
          folderPath: item.folderPath,
          status: item.status,
        });
        library.upsertMovie(item.id, {
          itemId: item.id,
          runtime: details.runtime,
          releaseDate: details.releaseDate,
          studio: details.studio,
          certification: details.certification,
        });
      } else {
        const details = await metadata.getSeries(item.providerId);
        library.upsertItem({
          module: item.module,
          type: item.type,
          title: details.name,
          sortTitle: details.name,
          year: yearOf(details.firstAirDate),
          overview: details.overview,
          posterPath: details.posterPath ?? "",
          provider: item.provider,
          providerId: item.providerId,
          monitor: item.monitor,
          rootFolderId: item.rootFolderId,
          folderPath: item.folderPath,
          status: item.status,
        });
      }
      itemsRefreshed += 1;
    } catch (error) {
      logger.error("metadata refresh failed", {
        item: item.id,
        title: item.title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { itemsRefreshed };
}

/**
 * Indexer health check job — tests each enabled indexer via `t=caps` and marks it
 * healthy or unhealthy based on the result. Runs hourly (spec §11).
 */
async function indexersHealth(context: JobHandlerDeps): Promise<Record<string, unknown>> {
  const { indexers, logger } = context;
  const enabledIndexers = indexers.enabled();
  const results = enabledIndexers.map(async (indexer) => {
    try {
      const adapter = indexers.adapterFor(indexer.id);
      if (adapter === undefined) {
        logger.error("indexer adapter missing", { id: indexer.id, name: indexer.name });
        return { ok: false, id: indexer.id, name: indexer.name };
      }
      await adapter.fetchCaps();
      indexers.setHealth(indexer.id, 0, true);
      return { ok: true, id: indexer.id, name: indexer.name };
    } catch (error_) {
      logger.error("indexer health check failed", {
        id: indexer.id,
        name: indexer.name,
        error: error_ instanceof Error ? error_.message : String(error_),
      });
      const current = indexers.findById(indexer.id);
      if (current !== null) {
        const failures = current.consecutiveFailures + 1;
        indexers.setHealth(indexer.id, failures, false);
      }
      return { ok: false, id: indexer.id, name: indexer.name };
    }
  });

  const outcomes = await Promise.all(results);
  let healthy = 0;
  let unhealthy = 0;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      healthy += 1;
    } else {
      unhealthy += 1;
    }
  }
  return { healthy, unhealthy };
}

/**
 * Session cleanup job — deletes expired sessions from the database.
 * Runs hourly (spec §11).
 */
function sessionsCleanup(context: JobHandlerDeps): Record<string, unknown> {
  const { db, logger } = context;
  const now = new Date().toISOString();
  const result = db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(now);
  const deleted = result.changes ?? 0;
  logger.info("sessions cleanup", { deleted });
  return { deleted };
}

/**
 * Jobs cleanup job — deletes job_runs rows older than 30 days so the history
 * table does not grow unbounded. Runs daily (spec §11).
 */
function jobsCleanup(context: JobHandlerDeps): Record<string, unknown> {
  const { db, logger } = context;
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const result = db.prepare(`DELETE FROM job_runs WHERE started_at < ?`).run(cutoff);
  const deleted = result.changes ?? 0;
  logger.info("jobs cleanup", { deleted });
  return { deleted };
}

export function createJobHandlers(module: JobModule = "tv"): JobHandlers {
  return {
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    rssSync: (context) => rssSync(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    backlogSearch: (context) => backlogSearch(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    metadataRefresh: (context) => metadataRefresh(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    indexersHealth: (context) => indexersHealth(context),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    sessionsCleanup: (context) => sessionsCleanup(context),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    jobsCleanup: (context) => jobsCleanup(context),
  };
}
