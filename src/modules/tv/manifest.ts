import type { ModuleManifest } from "../../core/modules";
import { createJobHandlers, refreshLibrary } from "../../core/job-handlers";
import { LIBRARIES } from "../../core/libraries";
import type { LibraryDefinition } from "../../core/libraries";
import { seriesRequests } from "../../core/requests/tmdb-source";
import { tvRoutes } from "./routes";
import { createTvService } from "./service";
import { sonarr } from "./sonarr";

/** The module of a library of series. */
function seriesModule(library: LibraryDefinition): ModuleManifest {
  const { id, longLabel, basePath } = library;
  const jobHandlers = createJobHandlers(id);
  return {
    id,
    name: longLabel,
    libraries: [library],
    routes: (context) => tvRoutes(context, id),
    refreshItem: async (context, itemId): Promise<void> => {
      await createTvService(context, id).refreshSeriesMetadata(itemId);
    },
    requests: seriesRequests,
    oldApp: sonarr,
    nav: [{ href: basePath, label: longLabel }],
    jobs: [
      {
        name: `${id}.rss-sync`,
        label: `${longLabel}: check for new releases`,
        intervalMs: 15 * 60 * 1000,
        handler: jobHandlers.rssSync,
      },
      {
        name: `${id}.backlog-search`,
        label: `${longLabel}: search for wanted items`,
        intervalMs: 24 * 60 * 60 * 1000,
        handler: jobHandlers.backlogSearch,
      },
      {
        name: `${id}.metadata-refresh`,
        label: `${longLabel}: refresh details`,
        intervalMs: 24 * 60 * 60 * 1000,
        // eslint-disable-next-line eslint/require-await -- returns a promise; the scheduler awaits it
        handler: async (context): Promise<Record<string, unknown>> => {
          const service = createTvService(context, id);
          return refreshLibrary(context, id, service.refreshSeriesMetadata);
        },
      },
    ],
    events: [],
    settings: { definitions: [] },
  };
}

export const tvModule = seriesModule(LIBRARIES.tv);

export const animeModule: ModuleManifest = { ...seriesModule(LIBRARIES.anime), offByDefault: true };
