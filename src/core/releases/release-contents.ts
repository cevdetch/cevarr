import { namedEpisodes } from "./parser";
import { findNumbered, numberedEpisodes, seasonsSpanned } from "./numbered-episodes";
import type { NumberedEpisodes } from "./numbered-episodes";
import type { Series } from "./wanted";

/** One season or episode of a series. */
export interface ItemPart {
  readonly field: "season" | "episode";
  readonly id: number;
}

/** The episodes of a season, by TVDB numbering where the series has it. */
function seasonEpisodes(series: Series, season: number): Series["episodes"] {
  const byTvdb = series.episodes.filter((episode) => episode.tvdbSeasonNumber === season);
  return byTvdb.length > 0
    ? byTvdb
    : series.episodes.filter((episode) => series.seasonNumbers.get(episode.seasonId) === season);
}

/** The episodes a season pack or an episode release holds; empty when any of them is unknown. */
export function episodesHeld(series: Series, named: NumberedEpisodes | null): Series["episodes"] {
  if (named === null) {
    return [];
  }
  const { season, episodes } = named;
  if (season !== null && episodes.length === 0) {
    return seasonEpisodes(series, season);
  }
  const held = episodes.flatMap((number) => findNumbered(series, season, number) ?? []);
  return held.length === episodes.length ? held : [];
}

/** What a release title names, with "Season.2" read as "Season 2". */
function namedIn(series: Series, title: string): NumberedEpisodes | null {
  return numberedEpisodes(title, series.counted) ?? namedEpisodes(title.replaceAll(/[._]+/gu, " "));
}

/** The episodes a release holds, a span of seasons included; empty when not known. */
export function contentsOf(series: Series, title: string): Series["episodes"] {
  const span = seasonsSpanned(title, series.counted);
  if (span === null) {
    return episodesHeld(series, namedIn(series, title));
  }
  const [first, last] = span;
  return Array.from({ length: last - first + 1 }, (_, index) => seasonEpisodes(series, first + index)).flat();
}

/**
 * Whether a release is for the season or episode asked for; null when its name
 * tells neither.
 */
export function fitsPart(series: Series, title: string, part: ItemPart): boolean | null {
  const asked = series.episodes.filter(
    (episode) => (part.field === "episode" ? episode.id : episode.seasonId) === part.id,
  );
  const isAsked = (episode: Series["episodes"][number] | null): boolean =>
    episode !== null && asked.some((entry) => entry.id === episode.id);
  const span = seasonsSpanned(title, series.counted);
  if (span !== null) {
    const [first, last] = span;
    return asked
      .flatMap((episode) => [episode.tvdbSeasonNumber, series.seasonNumbers.get(episode.seasonId)])
      .some((season) => typeof season === "number" && season >= first && season <= last);
  }
  const named = namedIn(series, title);
  if (named === null) {
    return null;
  }
  if (named.season === 0) {
    // TMDB and TheTVDB number specials differently, so an S00Exx release fits a
    // manual search for Specials or a special episode, never a regular one.
    return part.field === "season"
      ? series.seasonNumbers.get(part.id) === 0
      : asked.some((episode) => series.seasonNumbers.get(episode.seasonId) === 0);
  }
  if (named.episodes.length === 0) {
    return episodesHeld(series, named).some((episode) => isAsked(episode));
  }
  return named.episodes.some((number) => isAsked(findNumbered(series, named.season, number)));
}

/** Whether two releases of a series with absolute numbers hold the same; null when neither says what. */
export function holdsTheSame(series: Series, current: string, other: string): boolean | null {
  const [held, inOther] = [current, other].map((title) => {
    const known = contentsOf(series, title).map(({ id }) => id);
    return JSON.stringify(known.length > 0 ? known : namedIn(series, title));
  });
  return held === inOther && held === "null" ? null : held === inOther;
}
