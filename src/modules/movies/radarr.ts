import { connectArr, numberOf, readVideoProfiles, rootOf, textOf, videoFileOf } from "../../core/library/migrate/arr";
import { oldPath } from "../../core/library/migrate/paths";
import type { OldApp, OldLibrary, OldTitle } from "../../core/library/migrate/types";
import { fields } from "../../core/media-servers/http";

function toMovie(value: unknown): OldTitle[] {
  const movie = fields(value);
  const title = textOf(movie.title);
  const place = textOf(movie.path);
  if (title === null || place === null) {
    return [];
  }
  const folder = oldPath(place);
  const file = videoFileOf(movie.movieFile, folder);
  const tmdbId = numberOf(movie.tmdbId);
  return [
    {
      library: "movies",
      providerId: tmdbId === null ? null : String(tmdbId),
      title,
      year: numberOf(movie.year),
      monitored: movie.monitored === true,
      root: rootOf(folder, movie.rootFolderPath),
      profileId: numberOf(movie.qualityProfileId),
      files: file === null ? [] : [file],
    },
  ];
}

export const radarr: OldApp = {
  id: "radarr",
  name: "Radarr",
  exampleAddress: "http://radarr:7878",
  connect: async (connection) => {
    const list = await connectArr("Radarr", connection);
    return async (): Promise<OldLibrary> => {
      const [movies, profiles] = await Promise.all([list("movie?excludeLocalCovers=true"), readVideoProfiles(list)]);
      return { titles: movies.flatMap((movie) => toMovie(movie)), profiles };
    };
  },
};
