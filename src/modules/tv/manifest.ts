import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers, refreshLibrary } from "../../core/job-handlers";
import { LIBRARIES } from "../../core/libraries";
import { tvRoutes } from "./routes";
import { createTvService } from "./service";

const jobHandlers = createJobHandlers("tv");

export const tvModule: ModuleManifest = {
  id: "tv",
  name: "TV",
  library: LIBRARIES.tv,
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
      // eslint-disable-next-line eslint/require-await -- returns a promise; the scheduler awaits it
      handler: async (context): Promise<Record<string, unknown>> => {
        const service = createTvService(context);
        return refreshLibrary(context, "tv", service.refreshSeriesMetadata);
      },
    },
  ],
  events: [],
  settings: { definitions: [] },
};
