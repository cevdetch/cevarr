import type { Database } from "bun:sqlite";
import { LIBRARY_MODULES } from "../../core/libraries";
import { createLibraryRepository } from "../../core/library/repository";
import type { ModuleContext, ModuleManifest } from "../../core/modules";
import { audiobookshelfRoutes } from "./routes";
import { createAudiobookshelfService } from "./service";
import type { AudiobookshelfService } from "./service";
import { AUDIOBOOKSHELF_SETTINGS } from "./settings";

/** One service per database, so the page and the events share what is waiting. */
const services = new WeakMap<Database, AudiobookshelfService>();

function serviceFor({ db, settings, logger }: ModuleContext): AudiobookshelfService {
  let service = services.get(db);
  if (service === undefined) {
    const library = createLibraryRepository(db);
    service = createAudiobookshelfService({
      settings,
      logger,
      importFolders: () =>
        LIBRARY_MODULES.flatMap((module) =>
          library.findRootFolders(module).map((folder) => folder.path),
        ),
    });
    services.set(db, service);
  }
  return service;
}

/** Ends the waiting and the running scan requests on this database, before it closes. */
export function stopAudiobookshelf(db: Database): void {
  services.get(db)?.stop();
}

export const audiobookshelfModule: ModuleManifest = {
  id: "audiobookshelf",
  name: "Audiobookshelf",
  routes: (context) => audiobookshelfRoutes(context, serviceFor(context)),
  nav: [{ href: "/audiobookshelf", label: "Audiobookshelf", group: "system" }],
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
  ],
  settings: { definitions: AUDIOBOOKSHELF_SETTINGS },
};
