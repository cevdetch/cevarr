import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers } from "../../core/job-handlers";
import { tvRoutes } from "./routes";

const jobHandlers = createJobHandlers();

export const tvModule: ModuleManifest = {
  id: "tv",
  name: "TV",
  migrations: [],
  routes: tvRoutes,
  nav: [{ href: "/tv", label: "TV" }],
  jobs: [
    {
      name: "tv.rss-sync",
      intervalMs: 15 * 60 * 1000,
      handler: jobHandlers.rssSync,
    },
    {
      name: "tv.backlog-search",
      intervalMs: 24 * 60 * 60 * 1000,
      handler: jobHandlers.backlogSearch,
    },
  ],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "tv" },
};
