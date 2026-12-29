import { movedPath, oldPath } from "../../core/library/migrate/paths";
import type { OldApp, OldFile, OldLibrary, OldProfile, OldTitle } from "../../core/library/migrate/types";
import { oldVideoQuality, oldVideoQualityName } from "../../core/library/migrate/video-quality";
import { createMediaServerHttp, fields } from "../../core/media-servers/http";
import type { Quality } from "../../core/releases/types";

/** A library of thousands of movies comes in one answer. */
const READ_TIMEOUT_MS = 120_000;

function textOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A number above zero; Radarr writes 0 for none. */
function numberOf(value: unknown): number | null {
  return typeof value === "number" && value > 0 ? value : null;
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function parentOf(place: string): string {
  return place.slice(0, Math.max(place.lastIndexOf("/"), 1));
}

function toFile(value: unknown, folder: string): OldFile[] {
  const { path, relativePath, quality, releaseGroup } = fields(value);
  const own = textOf(path);
  const relative = textOf(relativePath);
  const place = own ?? (relative === null ? null : `${folder}/${relative}`);
  const name = textOf(fields(fields(quality).quality).name);
  return place === null
    ? []
    : [
        {
          path: oldPath(place),
          quality: name === null ? null : oldVideoQualityName(name),
          releaseGroup: textOf(releaseGroup),
        },
      ];
}

function toMovie(value: unknown): OldTitle[] {
  const movie = fields(value);
  const title = textOf(movie.title);
  const place = textOf(movie.path);
  if (title === null || place === null) {
    return [];
  }
  const folder = oldPath(place);
  const root = oldPath(textOf(movie.rootFolderPath) ?? "");
  const tmdbId = numberOf(movie.tmdbId);
  return [
    {
      library: "movies",
      providerId: tmdbId === null ? null : String(tmdbId),
      title,
      year: numberOf(movie.year),
      monitored: movie.monitored === true,
      // A folder that was moved by hand is in none of Radarr's.
      root: root !== "" && movedPath(folder, root, "/") !== null ? root : parentOf(folder),
      profileId: numberOf(movie.qualityProfileId),
      files: toFile(movie.movieFile, folder),
    },
  ];
}

/** The qualities a profile takes; some stand in groups. */
function allowedIn(items: readonly unknown[]): Quality[] {
  return items.flatMap((entry) => {
    const { allowed, quality, items: inside } = fields(entry);
    if (allowed !== true) {
      return [];
    }
    const members = listOf(inside);
    const names = members.length > 0 ? members.map((member) => fields(member).quality) : [quality];
    return names.flatMap((named) => oldVideoQuality(textOf(fields(named).name) ?? "") ?? []);
  });
}

function toProfile(value: unknown): OldProfile[] {
  const { id, name, items } = fields(value);
  return typeof id === "number"
    ? [{ id, name: textOf(name) ?? `Profile ${String(id)}`, qualities: allowedIn(listOf(items)) }]
    : [];
}

export const radarr: OldApp = {
  id: "radarr",
  name: "Radarr",
  exampleAddress: "http://radarr:7878",
  keyHint: "Radarr shows it under Settings → General.",
  libraries: ["movies"],
  connect: async ({ baseUrl, apiKey }) => {
    const http = createMediaServerHttp({
      name: "Radarr",
      baseUrl,
      authorization: { "X-Api-Key": apiKey },
      signal: new AbortController().signal,
      timeoutMs: READ_TIMEOUT_MS,
    });
    const { appName } = fields(await http.json("/api/v3/system/status"));
    if (appName !== "Radarr") {
      throw http.foreign();
    }

    async function list(path: string): Promise<readonly unknown[]> {
      const answer: unknown = await http.json(path);
      if (!Array.isArray(answer)) {
        throw http.foreign();
      }
      return answer as readonly unknown[];
    }

    return async (): Promise<OldLibrary> => {
      const [movies, profiles] = await Promise.all([
        list("/api/v3/movie?excludeLocalCovers=true"),
        list("/api/v3/qualityprofile"),
      ]);
      return {
        titles: movies.flatMap((movie) => toMovie(movie)),
        profiles: profiles.flatMap((profile) => toProfile(profile)),
      };
    };
  },
};
