import type { JobHandlerDeps } from "./modules";
import type { Release } from "./indexers/types";
import { rankRelease } from "./releases/ranking";
import { defaultTvProfile } from "./releases/quality";

export interface RssSyncStats {
  readonly indexersPolled: number;
  readonly releasesSeen: number;
  readonly newReleases: number;
  readonly grabbed: number;
  readonly skippedSeen: number;
}

export interface BacklogStats {
  readonly itemsSearched: number;
  readonly releasesFound: number;
  readonly grabbed: number;
}

export interface MetadataRefreshStats {
  readonly itemsRefreshed: number;
}

export interface JobHandlers {
  readonly rssSync: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly backlogSearch: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
  readonly metadataRefresh: (context: JobHandlerDeps) => Promise<Record<string, unknown>>;
}

function parseSeasonEpisode(title: string): {
  readonly season: number | null;
  readonly episode: number | null;
} {
  const seasonMatch = /(?:^|[^\d])S(?<season>\d{1,3})E(?<episode>\d{1,3})(?:[^\d]|$)/iu.exec(title);
  if (seasonMatch !== null) {
    const { groups } = seasonMatch;
    return {
      season: groups?.season === undefined ? null : Number(groups.season),
      episode: groups?.episode === undefined ? null : Number(groups.episode),
    };
  }
  return { season: null, episode: null };
}

async function rssSync(context: JobHandlerDeps): Promise<Record<string, unknown>> {
  const { indexers, releases, downloadsService, library, seenReleases, logger } = context;
  let indexersPolled = 0;
  let releasesSeen = 0;
  let newReleases = 0;
  let grabbed = 0;
  let skippedSeen = 0;

  const enabledIndexers = indexers.enabled();
  indexersPolled = enabledIndexers.length;

  const blocklist = new Set(releases.listBlocklist().map((row) => row.release_title));
  const qualityProfile = defaultTvProfile();
  const indexerPriority = (indexer: string): number => {
    const row = indexers.enabled().find((r) => r.name === indexer);
    return row === undefined ? 0 : row.priority;
  };

  const monitoredItems = library.findItems({
    module: "tv",
    type: "series",
    monitor: true,
    limit: 1000,
    offset: 0,
  }).items;

  for (const indexer of enabledIndexers) {
    const adapter = indexers.adapterFor(indexer.id);
    if (adapter === undefined || !adapter.supports("tv")) {
      continue;
    }
    let releases_$: Release[] = [];
    try {
      releases_$ = await adapter.rssFeed({ query: undefined });
    } catch (error) {
      logger.error("rss feed failed", {
        indexer: indexer.id,
        name: indexer.name,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    for (const release of releases_$) {
      releasesSeen += 1;
      const guid = release.guid ?? release.infohash ?? release.title;
      if (guid === null) {
        continue;
      }

      const alreadySeen = seenReleases.has(indexer.id, guid);
      if (alreadySeen) {
        skippedSeen += 1;
        continue;
      }

      if (blocklist.has(release.title)) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      const ranked = rankRelease(release, {
        profile: qualityProfile,
        blocklistedTitles: blocklist,
        indexerPriority,
        now: () => new Date(),
      });

      if (!ranked.accepted) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      const { season, episode } = parseSeasonEpisode(release.title);
      if (season === null || episode === null) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      let matchedItem: { readonly id: number; readonly title: string } | null = null;
      const releaseTitleLower = release.title.toLowerCase();
      for (const item of monitoredItems) {
        if (!releaseTitleLower.includes(item.title.toLowerCase())) {
          continue;
        }
        matchedItem = { id: item.id, title: item.title };
        break;
      }
      if (matchedItem === null) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      try {
        await downloadsService.grab({
          itemId: matchedItem.id,
          releaseTitle: release.title,
          link: release.link ?? "",
        });
        grabbed += 1;
        seenReleases.mark(indexer.id, guid);
      } catch (error) {
        logger.error("rss grab failed", {
          indexer: indexer.id,
          title: release.title,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      newReleases += 1;
    }
  }

  return { indexersPolled, releasesSeen, newReleases, grabbed, skippedSeen };
}

async function backlogSearch(context: JobHandlerDeps): Promise<Record<string, unknown>> {
  const { indexers, releases, downloadsService, library, logger } = context;
  let itemsSearched = 0;
  let releasesFound = 0;
  let grabbed = 0;

  const wantedItems = library.findItems({
    module: "tv",
    type: "series",
    status: "wanted",
    limit: 50,
    offset: 0,
  }).items;

  const qualityProfile = defaultTvProfile();
  const blocklist = new Set(releases.listBlocklist().map((row) => row.release_title));
  const indexerPriority = (indexer: string): number => {
    const row = indexers.enabled().find((r) => r.name === indexer);
    return row === undefined ? 0 : row.priority;
  };

  for (const item of wantedItems) {
    itemsSearched += 1;
    let found: Release[] = [];
    try {
      found = await indexers.search({
        query: item.title,
        mediaType: "tv",
      });
    } catch (error) {
      logger.error("backlog search failed", {
        item: item.id,
        title: item.title,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    releasesFound += found.length;
    const accepted = found.filter((release) => {
      const ranked = rankRelease(release, {
        profile: qualityProfile,
        blocklistedTitles: blocklist,
        indexerPriority,
        now: () => new Date(),
      });
      return ranked.accepted;
    });

    if (accepted.length > 0) {
      const [best] = accepted;
      if (best === undefined) {
        continue;
      }
      try {
        await downloadsService.grab({
          itemId: item.id,
          releaseTitle: best.title,
          link: best.link ?? "",
        });
        grabbed += 1;
      } catch (error) {
        logger.error("backlog grab failed", {
          item: item.id,
          title: best.title,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return { itemsSearched, releasesFound, grabbed };
}

async function metadataRefresh(context: JobHandlerDeps): Promise<Record<string, unknown>> {
  const { library, metadata, logger } = context;
  let itemsRefreshed = 0;

  const { items } = library.findItems({
    module: "tv",
    type: "series",
    limit: 1000,
    offset: 0,
  });

  for (const item of items) {
    try {
      await metadata.getSeries(item.providerId);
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

export function createJobHandlers(): JobHandlers {
  return { rssSync, backlogSearch, metadataRefresh };
}
