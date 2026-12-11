import type { ItemRow, EpisodeRow } from "../library/repository";
import type { Release } from "../indexers/types";
import { parseRelease } from "./parser";

/**
 * Release → item / release → episode matching.
 *
 * Cevarr matches a release (which uses TVDB numbering for TV) against the
 * library (which uses TMDB numbering). This module owns every release-matching
 * rule in one place: title normalization, season/episode parsing, movie
 * title+year matching, TV title matching, and TVDB-coordinate translation.
 * Callers pass in data they already hold — no repository or database access —
 * so the matcher is pure and unit-testable without a DB.
 */

/** Lowercase and strip non-alphanumerics so dot/underscore-separated release
 *  titles match spaced library titles. */
export function normalizeTitle(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "");
}

/** Parse "SxxEyy" coordinates out of a release title, anywhere in the string. */
export function parseSeasonEpisode(title: string): {
  readonly season: number | null;
  readonly episode: number | null;
} {
  const seasonMatch = /(?:^|[^\d])S(?<season>\d{1,3})E(?<episode>\d{1,3})(?:[^\d]|$)/iu.exec(title);
  if (seasonMatch === null) {
    return { season: null, episode: null };
  }
  const { groups } = seasonMatch;
  return {
    season: groups?.season === undefined ? null : Number(groups.season),
    episode: groups?.episode === undefined ? null : Number(groups.episode),
  };
}

/** Does this release target this movie? Title must appear (normalized) and
 *  years, when both known, must agree. */
export function matchMovie(item: ItemRow, release: Release): boolean {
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

/** Does this release target any of these TV items? Requires SxE coordinates in
 *  the release title, then a normalized title substring match. */
export function matchTvRelease(release: Release, items: readonly ItemRow[]): ItemRow | null {
  const { season, episode } = parseSeasonEpisode(release.title);
  if (season === null || episode === null) {
    return null;
  }
  const haystack = normalizeTitle(release.title);
  return items.find((item) => haystack.includes(normalizeTitle(item.title))) ?? null;
}

/** Match a release against candidate items for a module. Dispatches to movie
 *  or TV matching based on module. */
export function matchRelease(
  release: Release,
  candidates: readonly ItemRow[],
  module: "movies" | "tv",
): ItemRow | null {
  if (module === "tv") {
    return matchTvRelease(release, candidates);
  }
  return candidates.find((item) => matchMovie(item, release)) ?? null;
}

/** Are these two releases the same episode? Used to avoid re-grabbing a
 *  release the user already has in flight. Returns true when either title has
 *  no SxE coordinates (can't compare → treat as same). */
export function sameEpisode(currentTitle: string, release: Release): boolean {
  const current = parseRelease(currentTitle);
  if (current.season === null || current.episode === null) {
    return true;
  }
  const parsed = parseRelease(release.title);
  return parsed.season === current.season && parsed.episode === current.episode;
}

/**
 * Resolve release coordinates (TVDB numbering) to a stored library episode.
 * Exact TVDB match first; identity (TMDB numbers) as fallback so unmapped
 * series behave exactly as before. `seasonNumbers` maps season row id →
 * season number (the library repository's `findSeasonsBySeries` shape).
 *
 * Aliased as `resolveEpisode` in this module; `translateEpisode` remains the
 * established name re-exported from `metadata/mapping` for callers that import
 * it directly during incremental migration.
 */
export function translateEpisode(options: {
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly releaseSeason: number;
  readonly releaseEpisode: number;
}): EpisodeRow | null {
  const { episodes, seasonNumbers, releaseSeason, releaseEpisode } = options;
  const byTvdb = episodes.find(
    (episode) =>
      episode.tvdbSeasonNumber === releaseSeason && episode.tvdbEpisodeNumber === releaseEpisode,
  );
  if (byTvdb !== undefined) {
    return byTvdb;
  }
  return (
    episodes.find(
      (episode) =>
        seasonNumbers.get(episode.seasonId) === releaseSeason &&
        episode.episodeNumber === releaseEpisode,
    ) ?? null
  );
}

/** Alias of {@link translateEpisode} — the canonical name in this module. */
export const resolveEpisode = translateEpisode;
