import type { EpisodeDetails } from "./types";
import type { TvdbEpisode } from "./tvdb";

export { translateEpisode } from "../releases/matcher";

/**
 * TVDB numbering overlay helpers.
 *
 * TMDB seasons/episodes are the library structure. When a series has a TVDB
 * id, TVDB's aired-order episodes are matched onto TMDB episodes (by air
 * date, numbers as fallback) and the TVDB coordinates are stored on the
 * TMDB episode row. Releases use TVDB numbering, so grab/import translate
 * release (season, episode) through {@link translateEpisode} before acting.
 * Season 0 (specials) is skipped on both sides: specials ordering is
 * notoriously inconsistent between providers, and Cevarr does not model
 * season 0 in the library.
 */

export function coordinateKey(season: number, episode: number): string {
  return `${season}:${episode}`;
}

function coordinateDistance(episode: TvdbEpisode, seasonNumber: number, episodeNumber: number): number {
  return Math.abs(episode.seasonNumber - seasonNumber) * 1000 + Math.abs(episode.episodeNumber - episodeNumber);
}

/**
 * Match TVDB episodes onto TMDB episodes. Returns a map from TMDB
 * "season:episode" to the matched TVDB episode. A TVDB episode is claimed at
 * most once; TMDB episodes with no match are absent from the map (their
 * stored coordinates stay null and translation falls back to identity).
 */
export function matchTvdbEpisodes(
  tmdbEpisodes: readonly Pick<EpisodeDetails, "seasonNumber" | "episodeNumber" | "airDate">[],
  tvdbEpisodes: readonly TvdbEpisode[],
): Map<string, TvdbEpisode> {
  const candidates = tvdbEpisodes.filter((episode) => episode.seasonNumber > 0);
  const claimed = new Set<number>();
  const mapping = new Map<string, TvdbEpisode>();

  const byAirDate = new Map<string, TvdbEpisode[]>();
  for (const episode of candidates) {
    if (episode.airDate === null) {
      continue;
    }
    const bucket = byAirDate.get(episode.airDate) ?? [];
    bucket.push(episode);
    byAirDate.set(episode.airDate, bucket);
  }
  const byCoordinate = new Map<string, TvdbEpisode>();
  for (const episode of candidates) {
    byCoordinate.set(coordinateKey(episode.seasonNumber, episode.episodeNumber), episode);
  }

  for (const tmdb of tmdbEpisodes) {
    if (tmdb.seasonNumber <= 0) {
      continue;
    }
    const pick = (episode: TvdbEpisode | null): TvdbEpisode | null => {
      if (episode === null || claimed.has(episode.id)) {
        return null;
      }
      return episode;
    };

    // 1. Air-date match: among unclaimed candidates on that date, the
    //    numerically nearest (season, episode) wins — handles split/merged
    //    episodes sharing a premiere date.
    let match: TvdbEpisode | null = null;
    if (tmdb.airDate !== null) {
      const bucket = (byAirDate.get(tmdb.airDate) ?? []).filter((episode) => !claimed.has(episode.id));
      bucket.sort(
        (a, b) =>
          coordinateDistance(a, tmdb.seasonNumber, tmdb.episodeNumber) -
          coordinateDistance(b, tmdb.seasonNumber, tmdb.episodeNumber),
      );
      match = pick(bucket[0] ?? null);
    }

    // 2. Number fallback: same coordinates (covers providers with null dates).
    match ??= pick(byCoordinate.get(coordinateKey(tmdb.seasonNumber, tmdb.episodeNumber)) ?? null);

    if (match === null) {
      continue;
    }
    claimed.add(match.id);
    mapping.set(coordinateKey(tmdb.seasonNumber, tmdb.episodeNumber), match);
  }

  return mapping;
}

/**
 * The absolute number of each regular episode, by its "season:episode".
 * `given` holds the numbers already known, by the same key. An episode
 * without one takes the number after the episode before it, so with nothing
 * given the episodes are counted in order. It gets none when that number
 * belongs to another episode.
 */
export function absoluteNumbers(
  episodes: readonly EpisodeDetails[],
  given: ReadonlyMap<string, number>,
): Map<string, number> {
  const ordered = episodes
    .filter((episode) => episode.seasonNumber > 0)
    .toSorted((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  const taken = new Set(given.values());
  const numbers = new Map<string, number>();
  let last = 0;
  for (const { seasonNumber, episodeNumber } of ordered) {
    const key = coordinateKey(seasonNumber, episodeNumber);
    const known = given.get(key);
    if (known === undefined && taken.has(last + 1)) {
      continue;
    }
    last = known ?? last + 1;
    taken.add(last);
    numbers.set(key, last);
  }
  return numbers;
}
