import type { JobHandlerDeps } from "./modules";
import type { Release } from "./indexers/types";
import type { ItemRow } from "./library/repository";
import type { QualityProfile } from "./releases/types";
import { rankRelease } from "./releases/ranking";
import { defaultMovieProfile, defaultTvProfile } from "./releases/quality";
import { parseRelease } from "./releases/parser";

export type JobModule = "tv" | "movies";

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

function normalizeTitle(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "");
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

function movieReleaseMatches(item: ItemRow, release: Release): boolean {
  const haystack = normalizeTitle(release.title);
  const title = normalizeTitle(item.title);
  if (title === "" || !haystack.includes(title)) {
    return false;
  }
  if (item.year === null) {
    return true;
  }
  const parsedYear = parseRelease(release.title).year;
  return parsedYear === null || parsedYear === item.year;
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

      const alreadySeen = seenReleases.has(indexer.id, guid);
      if (alreadySeen) {
        skippedSeen += 1;
        continue;
      }

      if (blocklist.has(release.title)) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      let matchedItem: ItemRow | null = null;
      if (module === "tv") {
        const { season, episode } = parseSeasonEpisode(release.title);
        if (season === null || episode === null) {
          seenReleases.mark(indexer.id, guid);
          continue;
        }
        const releaseTitleLower = release.title.toLowerCase();
        matchedItem =
          monitoredItems.find((item) => releaseTitleLower.includes(item.title.toLowerCase())) ??
          null;
      } else {
        matchedItem = monitoredItems.find((item) => movieReleaseMatches(item, release)) ?? null;
      }

      if (matchedItem === null) {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      if (matchedItem.status === "available" || matchedItem.status === "downloading") {
        seenReleases.mark(indexer.id, guid);
        continue;
      }

      const ranked = rankRelease(release, {
        profile: profileFor(context, matchedItem, module),
        blocklistedTitles: blocklist,
        indexerPriority,
        now: () => new Date(),
      });

      if (!ranked.accepted) {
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

  return { indexersPolled, releasesSeen, newReleases, grabbed, skippedSeen };
}

async function backlogSearch(
  context: JobHandlerDeps,
  module: JobModule,
): Promise<Record<string, unknown>> {
  const { indexers, releases, library, logger } = context;
  let itemsSearched = 0;
  let releasesFound = 0;
  let grabbed = 0;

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
      found = found.filter((release) => movieReleaseMatches(item, release));
    }
    releasesFound += found.length;

    const ranked = found
      .map((release) =>
        rankRelease(release, {
          profile: profileFor(context, item, module),
          blocklistedTitles: blocklist,
          indexerPriority,
          now: () => new Date(),
        }),
      )
      .filter((entry) => entry.accepted);

    const best = ranked.at(0);
    if (best === undefined) {
      continue;
    }
    if (await grabRelease(context, module, { itemId: item.id, release: best.release })) {
      grabbed += 1;
    }
  }

  return { itemsSearched, releasesFound, grabbed };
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

export function createJobHandlers(module: JobModule = "tv"): JobHandlers {
  return {
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    rssSync: (context) => rssSync(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    backlogSearch: (context) => backlogSearch(context, module),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async handler
    metadataRefresh: (context) => metadataRefresh(context, module),
  };
}
