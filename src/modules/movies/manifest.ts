import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers } from "../../core/job-handlers";
import { moviesRoutes } from "./routes";

const jobHandlers = createJobHandlers("movies");

export const moviesModule: ModuleManifest = {
  id: "movies",
  name: "Movies",
  migrations: [],
  routes: moviesRoutes,
  nav: [{ href: "/movies", label: "Movies" }],
  jobs: [
    {
      name: "movies.rss-sync",
      intervalMs: 15 * 60 * 1000,
      handler: jobHandlers.rssSync,
    },
    {
      name: "movies.backlog-search",
      intervalMs: 24 * 60 * 60 * 1000,
      handler: jobHandlers.backlogSearch,
    },
    {
      name: "movies.metadata-refresh",
      intervalMs: 24 * 60 * 60 * 1000,
      handler: jobHandlers.metadataRefresh,
    },
  ],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "movies" },
};
