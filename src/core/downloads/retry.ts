import type { ItemRow } from "../library/repository";
import type { IndexerRegistry } from "../indexers/registry";
import type { ReleasesRepository } from "../releases/repository";
import { defaultMovieProfile, defaultTvProfile } from "../releases/quality";
import { matchReplacement } from "../releases/matcher";
import { rankReleases } from "../releases/ranking";

export interface NextRelease {
  readonly title: string;
  readonly link: string;
  readonly indexerId: number | null;
}

export interface FindNextReleaseOptions {
  readonly indexers: IndexerRegistry;
  readonly releases: ReleasesRepository;
  readonly item: ItemRow;
  readonly currentTitle: string;
  readonly excludeTitles: ReadonlySet<string>;
}

export async function findNextRelease(
  options: FindNextReleaseOptions,
): Promise<NextRelease | null> {
  const { indexers, releases, item, currentTitle, excludeTitles } = options;
  if (item.module !== "movies" && item.module !== "tv") {
    return null;
  }

  const blocklist = new Set([
    ...releases.listBlocklist().map((row) => row.release_title),
    currentTitle,
    ...excludeTitles,
  ]);

  const profile =
    releases.findItemQualityProfile(item.id) ??
    (item.module === "movies" ? defaultMovieProfile() : defaultTvProfile());
  const query =
    item.module === "movies" && item.year !== null
      ? `${item.title} ${String(item.year)}`
      : item.title;

  const found = await indexers.search({ query, mediaType: item.module });
  const candidates = found.filter((release) => matchReplacement(item, currentTitle, release));
  const indexerRows = indexers.enabled();
  const ranked = rankReleases(candidates, {
    profile,
    blocklistedTitles: blocklist,
    indexerPriority: (name) => indexerRows.find((row) => row.name === name)?.priority ?? 0,
    now: () => new Date(),
  });

  const best = ranked.find((entry) => entry.accepted && (entry.release.link ?? "") !== "");
  if (best === undefined) {
    return null;
  }
  return {
    title: best.release.title,
    link: best.release.link ?? "",
    indexerId: indexerRows.find((row) => row.name === best.release.indexer)?.id ?? null,
  };
}
