import type { Database } from "bun:sqlite";
import { showsModules } from "../compose";
import type { EventBus } from "../events";
import { LIBRARY_MODULES, owningModule } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { isBelow } from "./paths";
import { createMediaServerService } from "./service";
import type { MediaServerService } from "./service";
import { MEDIA_SERVERS } from "./settings";
import type { MediaServerAdapter } from "./types";

export interface MediaServer {
  readonly adapter: MediaServerAdapter;
  readonly service: MediaServerService;
}

export interface MediaServers {
  readonly list: readonly MediaServer[];
  /** Ends the waiting and the running requests, before the database closes. */
  readonly stop: () => void;
}

/** The media servers for the active modules, told through `bus` of files that are added, replaced or removed. */
export function createMediaServers(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly bus: Pick<EventBus, "subscribe">;
  /** The active modules. A server that shows none of them is left out. */
  readonly modules: readonly string[];
}): MediaServers {
  const { db, settings, logger, bus, modules } = options;
  const library = createLibraryRepository(db);
  const foldersOf = (among: readonly string[]): readonly string[] =>
    among.flatMap((module) => library.findRootFolders(module).map((folder) => folder.path));
  const importFolders = (): readonly string[] => foldersOf(LIBRARY_MODULES);
  const suited = MEDIA_SERVERS.filter(({ id }) => showsModules(id, modules));
  const list = suited.map((adapter) => ({
    adapter,
    service: createMediaServerService({ adapter, settings, logger, importFolders }),
  }));

  /** Without the files of modules the server does not show. */
  function concerning(serverId: string, paths: readonly string[]): readonly string[] {
    const shown = LIBRARY_MODULES.filter((module) => showsModules(serverId, [owningModule(module)]));
    const others = foldersOf(LIBRARY_MODULES.filter((module) => !shown.includes(module)));
    const own = foldersOf(shown);
    return paths.filter(
      (path) => own.some((folder) => isBelow(folder, path)) || !others.some((folder) => isBelow(folder, path)),
    );
  }

  /** Asks for the paths only when a server wants them. */
  function tell(paths: () => readonly string[], subtitles = false): void {
    try {
      const listening = list.filter(
        ({ adapter, service }) => (!subtitles || adapter.readsSubtitles) && service.listens(),
      );
      const changed = listening.length === 0 ? [] : paths();
      for (const { adapter, service } of listening) {
        service.changed(concerning(adapter.id, changed));
      }
    } catch (error) {
      logger.error("telling the media servers of a change failed", { error });
    }
  }

  function pathsOf(mediaFileIds: readonly number[]): string[] {
    const find = db.query<{ path: string }, [number]>("SELECT path FROM media_files WHERE id = ?");
    return mediaFileIds.flatMap((id) => find.get(id)?.path ?? []);
  }

  bus.subscribe({
    event: "import.finished",
    handler: ({ mediaFileIds, removedPaths }) => {
      tell(() => [...pathsOf(mediaFileIds), ...removedPaths]);
    },
  });
  for (const event of ["media.deleted", "media.restored"] as const) {
    bus.subscribe({
      event,
      handler: ({ paths }) => {
        tell(() => paths);
      },
    });
  }
  bus.subscribe({
    event: "media.moved",
    handler: ({ files }) => {
      tell(() => files.flatMap(({ from, to }) => [from, to]));
    },
  });
  bus.subscribe({
    event: "subtitles.changed",
    handler: ({ paths }) => {
      tell(() => paths, true);
    },
  });

  return {
    list,
    stop(): void {
      for (const { service } of list) {
        service.stop();
      }
    },
  };
}
