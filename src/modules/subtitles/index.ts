/* eslint-disable import/max-dependencies -- the module wires its sources to the service */
import type { Database } from "bun:sqlite";
import pkg from "../../../package.json";
import type { ModuleContext, ModuleManifest } from "../../core/modules";
import { createGestdownClient } from "./gestdown";
import { createOpenSubtitlesClient } from "./opensubtitles";
import { OPENSUBTITLES_API_KEY } from "./opensubtitles-key";
import type { OpenSubtitlesClient } from "./opensubtitles-types";
import type { SubtitleProvider } from "./provider";
import { subtitlesRoutes } from "./routes";
import { createSubtitleService } from "./service";
import type { RunStats, SubtitleService } from "./service";
import { isGestdownEnabled, isSubf2mEnabled, readCredentials, SUBTITLE_SETTINGS } from "./settings";
import { createSubf2mClient } from "./subf2m";

const SEARCH_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** One service per database, so the pages, the job and the events share a queue. */
const services = new WeakMap<Database, SubtitleService>();

/** Ends the subtitle work on this database, before it closes. */
export async function stopSubtitles(db: Database): Promise<void> {
  await services.get(db)?.stop();
}

export function createSubtitlesModule(
  options: {
    readonly provider?: OpenSubtitlesClient;
    /** The sources asked after OpenSubtitles. */
    readonly sources?: readonly SubtitleProvider[];
  } = {},
): ModuleManifest {
  function serviceFor(context: ModuleContext): SubtitleService {
    let service = services.get(context.db);
    if (service === undefined) {
      const { db, settings, logger, metadata, publish } = context;
      const provider =
        options.provider ??
        createOpenSubtitlesClient({
          credentials: () => readCredentials(settings),
          apiKey: OPENSUBTITLES_API_KEY,
          version: pkg.version,
          logger,
        });
      const sources = options.sources ?? [
        createGestdownClient({
          enabled: () => isGestdownEnabled(settings),
          version: pkg.version,
          logger,
        }),
        createSubf2mClient({
          enabled: () => isSubf2mEnabled(settings),
          version: pkg.version,
          logger,
        }),
      ];
      service = createSubtitleService({
        db,
        settings,
        logger,
        provider,
        sources,
        metadata,
        publish,
      });
      services.set(db, service);
    }
    return service;
  }

  return {
    id: "subtitles",
    name: "Subtitles",
    routes: (context) => subtitlesRoutes(context, serviceFor(context)),
    nav: [{ href: "/subtitles", label: "Subtitles" }],
    jobs: [
      {
        name: "subtitles.search",
        label: "Subtitles: search for missing ones",
        intervalMs: SEARCH_INTERVAL_MS,
        // eslint-disable-next-line typescript/promise-function-async -- returns a promise; the scheduler awaits it
        handler: (context): Promise<RunStats> => serviceFor(context).runSearch(),
      },
    ],
    events: [
      {
        event: "import.finished",
        handler: (payload, context): void => {
          serviceFor(context).importFinished(payload);
        },
      },
      {
        event: "media.deleted",
        handler: (payload, context): void => {
          serviceFor(context).mediaDeleted(payload);
        },
      },
    ],
    settings: { definitions: SUBTITLE_SETTINGS },
  };
}

export const subtitlesModule: ModuleManifest = createSubtitlesModule();
