import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers } from "../../core/job-handlers";
import { tvRoutes } from "./routes";

const jobHandlers = createJobHandlers("tv");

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
    {
      name: "tv.metadata-refresh",
      intervalMs: 24 * 60 * 60 * 1000,
      handler: jobHandlers.metadataRefresh,
    },
  ],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "tv" },
};
