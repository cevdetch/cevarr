import type { Database } from "bun:sqlite";
import { createMediaFilesRepository } from "../../import/repository";
import { coordinateKey, matchTvdbEpisodes } from "../../metadata/mapping";
import type { EpisodeRow, LibraryRepository, SeasonRow } from "../repository";
import type { FoundFile } from "../scan/files";
import { hasDetails } from "../scan/place-files";
import type { OldEpisode, OldSeries, OldTitle } from "./types";

interface SeriesDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
}

interface Matched {
  readonly episode: EpisodeRow;
  /** The same episode in the old app. */
  readonly old: OldEpisode | null;
}

/** The episodes of a season with those of the old app, which can number them otherwise. */
type MatchedSeasons = ReadonlyMap<SeasonRow, readonly Matched[]>;

/** What an old series is here. */
interface Match {
  readonly seasons: MatchedSeasons;
  readonly series: OldSeries;
}

function matchSeasons(library: LibraryRepository, itemId: number, { episodes }: OldSeries): MatchedSeasons {
  const seasons = library.findSeasonsBySeries(itemId);
  const own = Map.groupBy(library.findEpisodesBySeries(itemId), ({ seasonId }) => seasonId);
  const byId = new Map(episodes.map((episode) => [episode.id, episode]));
  const matches = matchTvdbEpisodes(
    seasons.flatMap(({ id, seasonNumber }) =>
      (own.get(id) ?? []).map(({ episodeNumber, airDate }) => ({ seasonNumber, episodeNumber, airDate })),
    ),
    episodes,
  );
  return new Map(
    seasons.map((season) => [
      season,
      (own.get(season.id) ?? []).map((episode) => {
        const match = matches.get(coordinateKey(season.seasonNumber, episode.episodeNumber));
        return { episode, old: match === undefined ? null : (byId.get(match.id) ?? null) };
      }),
    ]),
  );
}

/** Whether a season is monitored: the old app looks for each monitored episode, also in a season that is not. */
function isSeasonMonitored(
  { seasonNumber }: SeasonRow,
  episodes: readonly Matched[],
  { monitoredSeasons, monitorsNewSeasons }: OldSeries,
): boolean {
  const known = episodes.flatMap(({ old }) => old ?? []);
  if (known.length > 0) {
    return known.some((old) => old.monitored || monitoredSeasons.get(old.seasonNumber) === true);
  }
  const isNew = seasonNumber > Math.max(0, ...monitoredSeasons.keys());
  return monitoredSeasons.get(seasonNumber) ?? (isNew && monitorsNewSeasons);
}

function takeMonitoring(library: LibraryRepository, { seasons, series }: Match, today: string): void {
  for (const [season, episodes] of seasons) {
    const isMonitored = isSeasonMonitored(season, episodes, series);
    library.updateSeasonMonitor(season.id, isMonitored);
    // The episodes of a season that is not monitored stay as they are, so that turning it on is enough.
    for (const { episode, old } of isMonitored ? episodes : []) {
      // One the old app does not have is looked for only when it is still to come.
      const isToCome = episode.airDate === null || episode.airDate >= today;
      library.updateEpisodeMonitor(episode.id, old?.monitored ?? isToCome);
    }
  }
}

/** Links each file to the episodes the old app has it for; one without a match keeps what its name says. */
function takeLinks({ db }: SeriesDeps, { seasons, series }: Match, files: readonly FoundFile[]): void {
  const mediaFiles = createMediaFilesRepository(db);
  const own = new Map([...seasons.values()].flat().map(({ episode, old }) => [old?.id, episode.id]));
  const specials = new Set(series.episodes.filter(({ seasonNumber }) => seasonNumber === 0).map(({ id }) => id));
  for (const { path, told } of files) {
    const mediaFileId = mediaFiles.findMediaFileByPath(path)?.id;
    const held = told?.episodes ?? [];
    const wanted = new Set(held.flatMap((id) => own.get(id) ?? []));
    // Specials are not in the library. Such a file is set aside, or it would hold up the search for the series.
    const isSpecial = held.length > 0 && held.every((id) => specials.has(id));
    if (mediaFileId === undefined || (wanted.size === 0 && !isSpecial)) {
      continue;
    }
    const named = new Set(mediaFiles.findEpisodeIds(mediaFileId));
    for (const episodeId of named.difference(wanted)) {
      mediaFiles.unlinkEpisode({ mediaFileId, episodeId });
    }
    for (const episodeId of wanted.difference(named)) {
      mediaFiles.linkEpisode({ mediaFileId, episodeId });
    }
    // Where the name says something else, it must not count beside the links.
    mediaFiles.setEpisodesByHand(mediaFileId, isSpecial || named.symmetricDifference(wanted).size > 0);
  }
}

export interface SeriesToTake {
  readonly itemId: number;
  readonly title: OldTitle;
  readonly series: OldSeries;
  readonly files: readonly FoundFile[];
  /** Not for a series that was there before, which keeps what it monitors. */
  readonly withMonitoring: boolean;
}

/**
 * Gives an added series what the old app knew: which episodes its files hold, and what is monitored.
 * Until then it must not be monitored. Returns what could not be done, or null.
 */
export function takeSeries(deps: SeriesDeps, taken: SeriesToTake): string | null {
  const { db, library } = deps;
  const { itemId, title, series, files, withMonitoring } = taken;
  return db.transaction((): string | null => {
    const match = { series, seasons: matchSeasons(library, itemId, series) };
    takeLinks(deps, match, files);
    if (!withMonitoring) {
      return null;
    }
    if (!hasDetails(library, library.findItemById(itemId))) {
      return title.monitored
        ? "Its episodes could not be fetched from TMDB, so it is not monitored. Turn that on once they are there."
        : null;
    }
    takeMonitoring(library, match, new Date().toISOString().slice(0, 10));
    library.updateItemMonitor(itemId, title.monitored);
    return null;
  })();
}
