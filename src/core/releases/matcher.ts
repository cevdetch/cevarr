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

/** Fold case, accents and "&", then drop everything but letters and digits, so
 *  dot/underscore-separated release titles compare equal to library titles. */
export function normalizeTitle(value: string): string {
  return value
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .toLowerCase()
    .replaceAll("&", " and ")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "");
}

/** Leading "[group]" tags are not part of the title. */
function withoutLeadingTags(title: string): string {
  return title.replace(/^\s*(?:\[[^\]]*\]\s*)+/u, "");
}

/** Is `text`, the part of a release name in front of its year or episode
 *  number, this title? Allows a country suffix and an "AKA" second title. */
function namesTitle(text: string, title: string): boolean {
  const name = normalizeTitle(text);
  const wanted = normalizeTitle(title);
  if (wanted === "" || !name.startsWith(wanted)) {
    return false;
  }
  return /^(?:|us|uk|au|ca|nz|aka.+)$/u.test(name.slice(wanted.length));
}

const YEAR_TOKEN = /(?<!\d)(?<year>(?:19|20)\d{2})(?!\d)/gu;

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

/** Does this release target this movie? The text before the movie's year must
 *  be its title. Without any year in the release, the title must lead it. */
export function matchMovie(item: ItemRow, release: Release): boolean {
  const name = withoutLeadingTags(release.title);
  const years = [...name.matchAll(YEAR_TOKEN)];
  if (years.length === 0) {
    const title = normalizeTitle(item.title);
    return title !== "" && normalizeTitle(name).startsWith(title);
  }
  return years.some(
    (match) =>
      (item.year === null || Number(match[0]) === item.year) &&
      namesTitle(name.slice(0, match.index), item.title),
  );
}

/** Does this release target any of these TV items? Requires SxE coordinates;
 *  the text before them must be the series title, optionally with its year. */
export function matchTvRelease(release: Release, items: readonly ItemRow[]): ItemRow | null {
  const name = withoutLeadingTags(release.title);
  const coordinates = /(?:^|[^\d])S\d{1,3}E\d{1,3}(?:[^\d]|$)/iu.exec(name);
  if (coordinates === null) {
    return null;
  }
  const lead = name.slice(0, coordinates.index);
  const trailingYear = /[^\p{L}\p{N}](?<year>(?:19|20)\d{2})[^\p{L}\p{N}]*$/u.exec(lead);
  return (
    items.find((item) => {
      if (namesTitle(lead, item.title)) {
        return true;
      }
      return (
        trailingYear !== null &&
        (item.year === null || Number(trailingYear.groups?.year) === item.year) &&
        namesTitle(lead.slice(0, trailingYear.index), item.title)
      );
    }) ?? null
  );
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

/** Can this release stand in for a failed one: same movie, same episode, or
 *  a pack of the same season? */
export function matchReplacement(item: ItemRow, currentTitle: string, release: Release): boolean {
  if (item.module === "movies") {
    return matchMovie(item, release);
  }
  const current = parseRelease(currentTitle);
  if (current.season !== null && current.episode !== null) {
    return matchTvRelease(release, [item]) !== null && sameEpisode(currentTitle, release);
  }
  const parsed = parseRelease(release.title);
  const title = normalizeTitle(item.title);
  return (
    title !== "" &&
    normalizeTitle(withoutLeadingTags(release.title)).startsWith(title) &&
    parsed.season === current.season &&
    parsed.episode === null
  );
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
