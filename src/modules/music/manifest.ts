import { createJobHandlers } from "../../core/job-handlers";
import { LIBRARIES } from "../../core/libraries";
import type { ModuleManifest } from "../../core/modules";
import { lidarr } from "./lidarr";
import { albumRequests } from "./requests";
import { musicRoutes } from "./routes";
import { albumScanner } from "./scan/scanner";
import { createMusicService } from "./service";

const jobHandlers = createJobHandlers("music");

const HOUR_MS = 60 * 60 * 1000;
const REFRESH_AFTER_MS = 7 * 24 * HOUR_MS;
/** Per run, so that a large library is read over the day and not at once. */
const ARTISTS_PER_RUN = 10;
const ALBUMS_PER_RUN = 20;

export const musicModule: ModuleManifest = {
  id: "music",
  name: "Music",
  libraries: [LIBRARIES.music],
  routes: musicRoutes,
  scanner: (context) => albumScanner(context),
  requests: albumRequests,
  oldApp: lidarr,
  nav: [{ href: "/music", label: "Music" }],
  jobs: [
    {
      name: "music.rss-sync",
      label: "Music: check for new releases",
      intervalMs: HOUR_MS / 4,
      handler: jobHandlers.rssSync,
    },
    {
      name: "music.backlog-search",
      label: "Music: search for wanted items",
      intervalMs: 24 * HOUR_MS,
      handler: jobHandlers.backlogSearch,
    },
    {
      name: "music.metadata-refresh",
      label: "Music: refresh details",
      intervalMs: HOUR_MS,
      handler: async (context): Promise<Record<string, unknown>> => {
        const service = createMusicService(context);
        const before = new Date(Date.now() - REFRESH_AFTER_MS).toISOString();
        let artistsRefreshed = 0;
        for (const artist of service.music.artistsReadBefore(before).slice(0, ARTISTS_PER_RUN)) {
          try {
            // eslint-disable-next-line no-await-in-loop -- MusicBrainz takes one request at a time
            await service.refreshArtist(artist.id, false);
            artistsRefreshed += 1;
          } catch (error) {
            context.logger.error("artist refresh failed", {
              artist: artist.name,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await service.settled();
        const albumsLoaded = await service.loadMissing(ALBUMS_PER_RUN);
        return { artistsRefreshed, albumsLoaded };
      },
    },
  ],
  events: [],
  settings: { definitions: [] },
};
