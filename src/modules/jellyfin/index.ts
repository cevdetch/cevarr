import type { Database } from "bun:sqlite";
import type { ModuleContext, ModuleManifest } from "../../core/modules";
import { jellyfinRoutes } from "./routes";
import { createJellyfinService } from "./service";
import type { JellyfinService } from "./service";
import { JELLYFIN_SETTINGS } from "./settings";

/** One service per database, so the page and the events share what is waiting. */
const services = new WeakMap<Database, JellyfinService>();

function serviceFor({ db, settings, logger }: ModuleContext): JellyfinService {
  let service = services.get(db);
  if (service === undefined) {
    service = createJellyfinService({ settings, logger });
    services.set(db, service);
  }
  return service;
}

/** Ends the waiting refresh on this database, before it closes. */
export function stopJellyfin(db: Database): void {
  services.get(db)?.stop();
}

export const jellyfinModule: ModuleManifest = {
  id: "jellyfin",
  name: "Jellyfin",
  routes: (context) => jellyfinRoutes(context, serviceFor(context)),
  nav: [{ href: "/jellyfin", label: "Jellyfin", group: "system" }],
  jobs: [],
  events: [
    {
      event: "import.finished",
      handler: ({ mediaFileIds, removedPaths }, context): void => {
        const find = context.db.query<{ path: string }, [number]>(
          "SELECT path FROM media_files WHERE id = ?",
        );
        const added = mediaFileIds.flatMap((id) => find.get(id)?.path ?? []);
        serviceFor(context).changed([...added, ...removedPaths]);
      },
    },
    {
      event: "media.deleted",
      handler: ({ paths }, context): void => {
        serviceFor(context).changed(paths);
      },
    },
    {
      event: "subtitles.changed",
      handler: ({ paths }, context): void => {
        serviceFor(context).changed(paths);
      },
    },
  ],
  settings: { definitions: JELLYFIN_SETTINGS },
};
