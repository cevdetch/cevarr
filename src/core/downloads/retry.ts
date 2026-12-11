import type { ItemRow } from "../library/repository";
import type { IndexerRegistry } from "../indexers/registry";
import type { ReleasesRepository } from "../releases/repository";
import type { Release } from "../indexers/types";
import { defaultMovieProfile, defaultTvProfile } from "../releases/quality";
import { parseRelease } from "../releases/parser";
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

function normalize(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "");
}

function matchesMovie(item: ItemRow, release: Release): boolean {
  const title = normalize(item.title);
  if (title === "" || !normalize(release.title).includes(title)) {
    return false;
  }
  if (item.year === null) {
    return true;
  }
  const { year } = parseRelease(release.title);
  return year === null || year === item.year;
}

function sameEpisode(currentTitle: string, release: Release): boolean {
  const current = parseRelease(currentTitle);
  if (current.season === null || current.episode === null) {
    return true;
  }
  const parsed = parseRelease(release.title);
  return parsed.season === current.season && parsed.episode === current.episode;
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
  const candidates = found.filter((release) =>
    item.module === "movies" ? matchesMovie(item, release) : sameEpisode(currentTitle, release),
  );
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
