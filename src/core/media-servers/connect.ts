import type { Database } from "bun:sqlite";
import { LIBRARY_MODULES } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import type { EventSubscription, ModuleContext } from "../modules";
import { createMediaServerService } from "./service";
import type { MediaServerService } from "./service";
import type { MediaServerAdapter } from "./types";

export interface ConnectedMediaServer {
  /** One service per database, so the page and the events share what is waiting. */
  readonly serviceFor: (context: ModuleContext) => MediaServerService;
  /** Tells the server about files that were added, replaced or removed. */
  readonly events: readonly EventSubscription[];
  /** Ends the waiting and the running requests on this database, before it closes. */
  readonly stop: (db: Database) => void;
}

export function connectMediaServer(adapter: MediaServerAdapter): ConnectedMediaServer {
  const services = new WeakMap<Database, MediaServerService>();

  function serviceFor({ db, settings, logger }: ModuleContext): MediaServerService {
    let service = services.get(db);
    if (service === undefined) {
      const library = createLibraryRepository(db);
      service = createMediaServerService({
        adapter,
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

  const events: EventSubscription[] = [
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
  ];
  if (adapter.readsSubtitles) {
    events.push({
      event: "subtitles.changed",
      handler: ({ paths }, context): void => {
        serviceFor(context).changed(paths);
      },
    });
  }

  return {
    serviceFor,
    events,
    stop(db): void {
      services.get(db)?.stop();
    },
  };
}
