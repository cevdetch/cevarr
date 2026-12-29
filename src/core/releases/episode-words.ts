/**
 * The words that name an episode or a season in an indexer search. Releases use
 * TVDB numbers, so those are used where an episode is mapped to them.
 */
interface NumberedEpisode {
  readonly episodeNumber: number;
  readonly tvdbSeasonNumber: number | null;
  readonly tvdbEpisodeNumber: number | null;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

export function episodeWords(episode: NumberedEpisode, seasonNumber: number): string {
  const { tvdbSeasonNumber, tvdbEpisodeNumber } = episode;
  const mapped = tvdbSeasonNumber !== null && tvdbEpisodeNumber !== null;
  const season = mapped ? tvdbSeasonNumber : seasonNumber;
  const number = mapped ? tvdbEpisodeNumber : episode.episodeNumber;
  return `S${twoDigits(season)}E${twoDigits(number)}`;
}

/** The words to search for an episode by: its season and number, then its absolute number where releases use one. */
export function episodeSearches(
  episode: NumberedEpisode & { readonly absoluteNumber: number | null },
  seasonNumber: number,
  { absoluteNumbers }: { readonly absoluteNumbers: boolean },
): readonly string[] {
  const words = episodeWords(episode, seasonNumber);
  return absoluteNumbers && episode.absoluteNumber !== null ? [words, twoDigits(episode.absoluteNumber)] : [words];
}

/** The TVDB season is used only when every episode is in it; otherwise the stored number stands. */
export function seasonWords(episodes: readonly NumberedEpisode[], seasonNumber: number): string {
  const numbers = new Set(
    episodes.map(({ tvdbSeasonNumber, tvdbEpisodeNumber }) =>
      tvdbSeasonNumber === null || tvdbEpisodeNumber === null ? seasonNumber : tvdbSeasonNumber,
    ),
  );
  const [only = seasonNumber] = numbers.size === 1 ? numbers : [];
  return `S${twoDigits(only)}`;
}
