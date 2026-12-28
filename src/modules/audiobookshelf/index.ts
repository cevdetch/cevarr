import { connectMediaServer } from "../../core/media-servers/connect";
import type { ModuleManifest } from "../../core/modules";
import { audiobookshelf } from "./adapter";
import { audiobookshelfRoutes } from "./routes";
import { AUDIOBOOKSHELF_SETTINGS } from "./settings";

const server = connectMediaServer(audiobookshelf);

export const stopAudiobookshelf = server.stop;

export const audiobookshelfModule: ModuleManifest = {
  id: "audiobookshelf",
  name: "Audiobookshelf",
  routes: (context) => audiobookshelfRoutes(context, server.serviceFor(context)),
  nav: [{ href: "/audiobookshelf", label: "Audiobookshelf", group: "system" }],
  jobs: [],
  events: server.events,
  settings: { definitions: AUDIOBOOKSHELF_SETTINGS },
};
