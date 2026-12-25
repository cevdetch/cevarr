import { AlreadyGrabbedError } from "./downloads/already-grabbed-error";
import { readFileLanguages } from "./import/file-languages";
import { libraryFor } from "./libraries";
import type { LibraryModule } from "./libraries";
import type { JobHandlerDeps } from "./modules";
import type { Release } from "./indexers/types";
import { findMonitoredItems } from "./library/repository";
import { releaseGuid } from "./releases/grab-decision";
import {
  grabPlanned,
  markSeen,
  searchAll,
  searchedByTitle,
  wantedQueries,
} from "./search-and-grab";
import { recordSearch } from "./search-outcomes";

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
}

async function rssSync(
  context: JobHandlerDeps,
  module: LibraryModule,
): Promise<Record<string, unknown>> {
  const { indexers, seenReleases, logger, grabDecision } = context;
  let releasesSeen = 0;

  const enabledIndexers = indexers.enabled();
  const indexersPolled = enabledIndexers.length;
  const found: Release[] = [];
  const seenBefore: Release[] = [];

  for (const indexer of enabledIndexers) {
    const adapter = indexers.adapterFor(indexer.id);
    if (adapter?.supports(module) !== true) {
      continue;
    }
    let feed: Release[];
    try {
      feed = await adapter.rssFeed({ mediaType: module });
    } catch (error) {
      logger.error("rss feed failed", {
        indexer: indexer.id,
        name: indexer.name,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    releasesSeen += feed.length;
    seenBefore.push(
      ...feed.filter((release) => seenReleases.has(indexer.id, releaseGuid(release))),
    );
    // Marked before planning so the delay clock is running.
    seenReleases.markMany(
      indexer.id,
      feed.map((release) => releaseGuid(release)),
    );
    found.push(...feed);
  }

  const { grabs, held } = grabDecision.plan(module, found);
  const grabbed = new Set<Release>();
  for (const planned of grabs) {
    const release = await grabPlanned(context, module, planned);
    if (release !== null) {
      grabbed.add(release);
    }
  }
  const waiting = new Set(held.map((entry) => entry.release));

  return {
    indexersPolled,
    releasesSeen,
    newReleases: grabs.length,
    grabbed: grabbed.size,
    delayed: held.length,
    skippedSeen: seenBefore.filter((release) => !grabbed.has(release) && !waiting.has(release))
      .length,
  };
}

const BACKLOG_ITEM_LIMIT = 50;
const BACKLOG_GRAB_LIMIT = 20;
async function backlogSearch(
  context: JobHandlerDeps,
  module: LibraryModule,
  cursor: { lastItemId: number },
): Promise<Record<string, unknown>> {
  const { db, library, releases, grabDecision } = context;
  let itemsSearched = 0;
  let releasesFound = 0;
  let grabbed = 0;
  let delayed = 0;

  // Resume after the item the previous run ended on, wrapping around.
  const items = findMonitoredItems(library, module).toSorted((left, right) => left.id - right.id);
  const resumeAt = items.findIndex((item) => item.id > cursor.lastItemId);
  const ordered = resumeAt === -1 ? items : [...items.slice(resumeAt), ...items.slice(0, resumeAt)];

  for (const item of ordered) {
    if (itemsSearched >= BACKLOG_ITEM_LIMIT || grabbed >= BACKLOG_GRAB_LIMIT) {
      break;
    }
    if ((releases.findItemQualityProfile(item.id)?.languages.length ?? 0) > 0) {
      await readFileLanguages(db, item.id);
    }
    const targets = grabDecision.wantedTargets(item.id);
    if (targets.length === 0) {
      continue;
    }
    cursor.lastItemId = item.id;
    itemsSearched += 1;

    let failed = false;
    const failedIndexers = new Set<string>();
    const found = await searchAll(context, module, {
      queries: wantedQueries(context, item, targets),
      onFailure: ({ name }) => {
        failedIndexers.add(name);
      },
      onError: (error) => {
        failed = true;
        context.logger.error("backlog search failed", {
          item: item.id,
          title: item.title,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    releasesFound += found.length;
    markSeen(context, found);

    const plan = grabDecision.plan(module, found, { itemId: item.id });
    delayed += plan.held.length;
    const taken: { episodeId: number | null; title: string }[] = [];
    const notTaken: { episodeId: number | null }[] = [];
    for (const planned of plan.grabs) {
      if (grabbed >= BACKLOG_GRAB_LIMIT) {
        break;
      }
      const release = await grabPlanned(context, module, {
        ...planned,
        onError: (error) => {
          if (!(error instanceof AlreadyGrabbedError)) {
            notTaken.push({ episodeId: planned.target.episodeId });
          }
        },
      });
      if (release !== null) {
        grabbed += 1;
        taken.push({ episodeId: planned.target.episodeId, title: release.title });
      }
    }
    recordSearch(context, {
      itemId: item.id,
      module,
      source: "backlog",
      targets,
      found,
      grabbed: taken,
      held: plan.held,
      notTaken,
      failed,
      failedIndexers,
      truncated: searchedByTitle(targets),
    });
  }

  return { itemsSearched, releasesFound, grabbed, delayed };
}

const REFRESH_PAGE_SIZE = 200;

/**
 * Refresh every item of a module. The module supplies how one item is
 * refreshed, so the job and the Refresh button store the same data.
 */
export async function refreshLibrary(
  context: Pick<JobHandlerDeps, "library" | "logger">,
  module: LibraryModule,
  refreshItem: (itemId: number) => Promise<void>,
): Promise<Record<string, unknown>> {
  const { library, logger } = context;
  let itemsRefreshed = 0;
  const items: { readonly id: number; readonly title: string }[] = [];
  // Collect first: a refresh can rename an item and move it between pages.
  for (;;) {
    const page = library.findItems({
      module,
      type: libraryFor(module).itemType,
      limit: REFRESH_PAGE_SIZE,
      offset: items.length,
    });
    items.push(...page.items);
    if (page.items.length < REFRESH_PAGE_SIZE) {
      break;
    }
  }

  for (const item of items) {
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- one item at a time keeps within the provider rate limit
      await refreshItem(item.id);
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
export async function indexersHealth(context: JobHandlerDeps): Promise<Record<string, unknown>> {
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
export function sessionsCleanup(context: JobHandlerDeps): Record<string, unknown> {
  const { db, logger } = context;
  const now = new Date().toISOString();
  const result = db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(now);
  const deleted = result.changes ?? 0;
  logger.info("sessions cleanup", { deleted });
  return { deleted };
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Jobs cleanup job — deletes job_runs rows so the history table does not grow
 * unbounded: everything after 30 days, and a success after one day when its job
 * has succeeded since. The last run of each job stays. Runs daily (spec §11).
 */
export function jobsCleanup(
  context: Pick<JobHandlerDeps, "db" | "logger">,
): Record<string, unknown> {
  const { db, logger } = context;
  // Ids rise with the start of a run, so the highest one of a job is its last.
  const result = db
    .prepare(
      `DELETE FROM job_runs
       WHERE (started_at < ?
           AND id NOT IN (SELECT MAX(id) FROM job_runs GROUP BY job_name))
         OR (status = 'success' AND started_at < ?
           AND id NOT IN (SELECT MAX(id) FROM job_runs WHERE status = 'success' GROUP BY job_name))`,
    )
    .run(daysAgo(30), daysAgo(1));
  const deleted = result.changes ?? 0;
  logger.info("jobs cleanup", { deleted });
  return { deleted };
}

export function createJobHandlers(module: LibraryModule = "tv"): JobHandlers {
  // Where the next backlog run resumes; kept for the life of the handlers.
  const backlogCursor = { lastItemId: 0 };
  return {
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    rssSync: (context) => rssSync(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    backlogSearch: (context) => backlogSearch(context, module, backlogCursor),
  };
}
