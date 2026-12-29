export const RADARR_KEY = "test-key";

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

export interface FakeRadarr {
  readonly address: string;
  /** Paths asked, in order. */
  readonly asked: string[];
  /** Requests that would change something. */
  readonly changes: string[];
  movies: readonly RadarrMovie[];
  /** The name in the status. */
  appName: string;
  /** Leads every request to this address. */
  redirect?: string;
  /** Answers the library with an error. */
  broken?: boolean;
  readonly stop: () => Promise<void>;
}

const PROFILES = [
  {
    id: 1,
    name: "Any",
    items: [
      { allowed: true, quality: { id: 4, name: "HDTV-720p" }, items: [] },
      { allowed: false, quality: { id: 1, name: "SDTV" }, items: [] },
    ],
  },
  {
    id: 6,
    name: "Best films",
    items: [
      {
        allowed: true,
        name: "WEB 2160p",
        items: [
          { allowed: true, quality: { id: 18, name: "WEBDL-2160p" } },
          { allowed: true, quality: { id: 17, name: "WEBRip-2160p" } },
        ],
      },
      { allowed: true, quality: { id: 19, name: "Bluray-2160p" }, items: [] },
    ],
  },
];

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

/** Answers as Radarr 5 does. */
export function startRadarr(movies: readonly RadarrMovie[] = []): FakeRadarr {
  const world: Omit<FakeRadarr, "address" | "stop"> = { asked: [], changes: [], movies, appName: "Radarr" };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request): Response => {
      const { pathname } = new URL(request.url);
      world.asked.push(pathname);
      if (request.method !== "GET") {
        world.changes.push(pathname);
      }
      if (world.redirect !== undefined) {
        return Response.redirect(world.redirect, 302);
      }
      if (request.headers.get("x-api-key") !== RADARR_KEY) {
        return new Response(null, { status: 401 });
      }
      switch (pathname) {
        case "/api/v3/system/status": {
          return Response.json({ appName: world.appName, version: "5.27.0" });
        }
        case "/api/v3/qualityprofile": {
          return Response.json(PROFILES);
        }
        case "/api/v3/movie": {
          return world.broken === true
            ? new Response(null, { status: 500 })
            : Response.json(world.movies.map((movie, index) => movieOf(movie, index)));
        }
        default: {
          return new Response(null, { status: 404 });
        }
      }
    },
  });
  return Object.assign(world, {
    address: `http://127.0.0.1:${String(server.port)}`,
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  });
}
