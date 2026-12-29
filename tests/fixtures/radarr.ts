import { startOldApp } from "./old-app";
import type { FakeOldApp } from "./old-app";

export interface RadarrMovie {
  readonly tmdbId: number;
  readonly title: string;
  readonly year?: number;
  readonly monitored?: boolean;
  /** The folder of the movie. */
  readonly path: string;
  readonly root?: string;
  readonly profile?: number;
  /** The path of the file, its quality and its group. */
  readonly file?: readonly [path: string, quality: string, group?: string];
}

function movieOf(movie: RadarrMovie, index: number): Readonly<Record<string, unknown>> {
  const { tmdbId, title, year = 2000, monitored = true, path, root = "/movies", profile = 1, file } = movie;
  return {
    id: index + 1,
    tmdbId,
    title,
    year,
    monitored,
    path,
    rootFolderPath: root,
    qualityProfileId: profile,
    hasFile: file !== undefined,
    ...(file === undefined
      ? {}
      : { movieFile: { path: file[0], quality: { quality: { name: file[1] } }, releaseGroup: file[2] } }),
  };
}

export function startRadarr(movies: readonly RadarrMovie[] = []): FakeOldApp {
  return startOldApp("Radarr", { movie: () => movies.map((movie, index) => movieOf(movie, index)) });
}
