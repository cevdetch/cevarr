import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers, refreshLibrary } from "../../core/job-handlers";
import { LIBRARIES } from "../../core/libraries";
import { movieRequests } from "../../core/requests/tmdb-source";
import { radarr } from "./radarr";
import { moviesRoutes } from "./routes";
import { createMovieService } from "./service";

const jobHandlers = createJobHandlers("movies");

export const moviesModule: ModuleManifest = {
  id: "movies",
  name: "Movies",
  libraries: [LIBRARIES.movies],
  routes: moviesRoutes,
  refreshItem: async (context, itemId): Promise<void> => {
    await createMovieService(context).refreshMovieMetadata(itemId);
  },
  requests: movieRequests,
  oldApp: radarr,
  nav: [{ href: "/movies", label: "Movies" }],
  jobs: [
    {
      name: "movies.rss-sync",
      label: "Movies: check for new releases",
      intervalMs: 15 * 60 * 1000,
      handler: jobHandlers.rssSync,
    },
    {
      name: "movies.backlog-search",
      label: "Movies: search for wanted items",
      intervalMs: 24 * 60 * 60 * 1000,
      handler: jobHandlers.backlogSearch,
    },
    {
      name: "movies.metadata-refresh",
      label: "Movies: refresh details",
      intervalMs: 24 * 60 * 60 * 1000,
      // eslint-disable-next-line eslint/require-await -- returns a promise; the scheduler awaits it
      handler: async (context): Promise<Record<string, unknown>> => {
        const service = createMovieService(context);
        return refreshLibrary(context, "movies", service.refreshMovieMetadata);
      },
    },
  ],
  events: [],
  settings: { definitions: [] },
};
