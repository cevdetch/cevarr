import { LIBRARIES } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import {
  connectArr,
  listOf,
  numberOf,
  readVideoProfiles,
  rootOf,
  textOf,
  videoFileOf,
} from "../../core/library/migrate/arr";
import type { ReadList } from "../../core/library/migrate/arr";
import { oldPath } from "../../core/library/migrate/paths";
import type { OldApp, OldEpisode, OldFile, OldLibrary, OldTitle } from "../../core/library/migrate/types";
import { forEachLimited } from "../../core/limited";
import { fields } from "../../core/media-servers/http";

/** Series read together; each takes two requests. */
const READS = 4;

/** The library of a series, and why it is left out when that one is off. */
function placeOf(
  seriesType: unknown,
  active: ReadonlySet<LibraryModule>,
): { readonly library: LibraryModule; readonly leftOut?: string } {
  if (seriesType === "anime" && active.has("anime")) {
    return { library: "anime" };
  }
  return active.has("tv")
    ? { library: "tv" }
    : { library: "tv", leftOut: `It is no anime, and the ${LIBRARIES.tv.longLabel} module is off.` };
}

function toEpisode(value: unknown): OldEpisode[] {
  const { id, seasonNumber, episodeNumber, absoluteEpisodeNumber, title, airDate, monitored } = fields(value);
  return typeof id === "number" && typeof seasonNumber === "number" && typeof episodeNumber === "number"
    ? [
        {
          id,
          seasonNumber,
          episodeNumber,
          absoluteNumber: numberOf(absoluteEpisodeNumber),
          title: textOf(title) ?? "",
          airDate: textOf(airDate),
          monitored: monitored === true,
        },
      ]
    : [];
}

/** The files of a series, each with the episodes Sonarr has it for. */
function filesOf(files: readonly unknown[], episodes: readonly unknown[], folder: string): OldFile[] {
  const holders = Map.groupBy(episodes, (episode) => numberOf(fields(episode).episodeFileId));
  return files.flatMap((value) => {
    const file = videoFileOf(value, folder);
    const held = holders.get(numberOf(fields(value).id)) ?? [];
    return file === null
      ? []
      : [Object.assign(file, { episodes: held.flatMap((episode) => numberOf(fields(episode).id) ?? []) })];
  });
}

async function readSeries(
  list: ReadList,
  value: unknown,
  active: ReadonlySet<LibraryModule>,
): Promise<OldTitle | null> {
  const series = fields(value);
  const title = textOf(series.title);
  const place = textOf(series.path);
  if (typeof series.id !== "number" || title === null || place === null) {
    return null;
  }
  const folder = oldPath(place);
  const [tmdbId, tvdbId] = [numberOf(series.tmdbId), numberOf(series.tvdbId)];
  const where = placeOf(series.seriesType, active);
  const own = `seriesId=${String(series.id)}`;
  const [episodes, files] =
    where.leftOut === undefined ? await Promise.all([list(`episode?${own}`), list(`episodefile?${own}`)]) : [[], []];
  return {
    ...where,
    providerId: tmdbId === null ? null : String(tmdbId),
    tvdbId: tvdbId === null ? null : String(tvdbId),
    title,
    year: numberOf(series.year),
    monitored: series.monitored === true,
    root: rootOf(folder, series.rootFolderPath),
    profileId: numberOf(series.qualityProfileId),
    files: filesOf(files, episodes, folder),
    series: {
      episodes: episodes.flatMap((episode) => toEpisode(episode)),
      monitoredSeasons: new Map(
        listOf(series.seasons).flatMap((season) => {
          const { seasonNumber, monitored } = fields(season);
          return typeof seasonNumber === "number" ? [[seasonNumber, monitored === true] as const] : [];
        }),
      ),
      // Older versions have no such choice and take new seasons.
      monitorsNewSeasons: series.monitorNewItems !== "none",
    },
  };
}

export const sonarr: OldApp = {
  id: "sonarr",
  name: "Sonarr",
  exampleAddress: "http://sonarr:8989",
  connect: async (connection, active) => {
    const list = await connectArr("Sonarr", connection);
    return async (): Promise<OldLibrary> => {
      const [all, profiles] = await Promise.all([list("series"), readVideoProfiles(list)]);
      const read = new Map<unknown, OldTitle | null>();
      await forEachLimited(all, READS, async (series) => {
        read.set(series, await readSeries(list, series, active));
      });
      return { titles: all.flatMap((series) => read.get(series) ?? []), profiles };
    };
  },
};
