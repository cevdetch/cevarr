import type { LibraryRepository } from "../../src/core";

/** Adds a monitored series with one season, whose episodes air on these days. */
export function addSeries(
  library: LibraryRepository,
  title: string,
  airDates: readonly (string | null)[],
): { readonly id: number; readonly episodeIds: readonly number[] } {
  const { id } = library.upsertItem({
    module: "tv",
    type: "series",
    title,
    sortTitle: title,
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: `series-${title}`,
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });
  library.upsertSeries(id, {
    itemId: id,
    network: "",
    firstAirDate: null,
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "Season 1",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: airDates.map((airDate, index) => ({
          episodeNumber: index + 1,
          absoluteNumber: null,
          title: `Episode ${String(index + 1)}`,
          airDate,
          overview: "",
          stillPath: "",
          monitored: true,
          tvdbSeasonNumber: null,
          tvdbEpisodeNumber: null,
          tvdbEpisodeId: null,
        })),
      },
    ],
  });
  return { id, episodeIds: library.findEpisodesBySeries(id).map((episode) => episode.id) };
}
