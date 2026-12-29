import { startOldApp } from "./old-app";
import type { FakeOldApp } from "./old-app";

export interface SonarrEpisode {
  readonly season: number;
  readonly number: number;
  readonly airDate?: string;
  readonly monitored?: boolean;
  /** The name of its file, below the folder of the series. */
  readonly file?: string;
}

export interface SonarrSeries {
  readonly tmdbId?: number;
  readonly tvdbId?: number;
  readonly title: string;
  readonly type?: "standard" | "daily" | "anime";
  readonly monitored?: boolean;
  /** Seasons that are not monitored. */
  readonly offSeasons?: readonly number[];
  readonly monitorNewItems?: "all" | "none";
  readonly episodes?: readonly SonarrEpisode[];
}

function numberIn(query: URLSearchParams): number {
  return Number(query.get("seriesId")) - 1;
}

/** The names of the files of a series; the place in the list makes the id. */
function filesOf({ episodes = [] }: SonarrSeries): readonly string[] {
  return [...new Set(episodes.flatMap(({ file }) => file ?? []))];
}

function seriesOf(series: SonarrSeries, index: number): Readonly<Record<string, unknown>> {
  const { tmdbId = 0, tvdbId = 0, title, type = "standard", monitored = true, offSeasons = [], episodes = [] } = series;
  const seasons = [...new Set(episodes.map(({ season }) => season))];
  return {
    id: index + 1,
    title,
    year: 2017,
    tmdbId,
    tvdbId,
    seriesType: type,
    monitored,
    monitorNewItems: series.monitorNewItems ?? "all",
    path: `/tv/${title}`,
    rootFolderPath: "/tv/",
    qualityProfileId: 1,
    seasons: seasons.map((season) => ({ seasonNumber: season, monitored: !offSeasons.includes(season) })),
  };
}

export function startSonarr(all: readonly SonarrSeries[]): FakeOldApp {
  const find = (query: URLSearchParams): SonarrSeries => all[numberIn(query)] ?? { title: "" };
  return startOldApp("Sonarr", {
    series: () => all.map((series, index) => seriesOf(series, index)),
    episode: (query) => {
      const series = find(query);
      const files = filesOf(series);
      return (series.episodes ?? []).map(({ season, number, airDate, monitored = true, file }, index) => ({
        id: index + 1,
        seasonNumber: season,
        episodeNumber: number,
        airDate,
        monitored,
        // 0 for none.
        episodeFileId: file === undefined ? 0 : files.indexOf(file) + 1,
      }));
    },
    episodefile: (query) => {
      const series = find(query);
      return filesOf(series).map((file, index) => ({
        id: index + 1,
        path: `/tv/${series.title}/${file}`,
        quality: { quality: { name: "Bluray-1080p Remux" } },
        releaseGroup: "GRP",
      }));
    },
  });
}
