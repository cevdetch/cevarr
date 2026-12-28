import { connectMediaServer } from "../../core/media-servers/connect";
import type { ModuleManifest } from "../../core/modules";
import { jellyfin } from "./adapter";
import { jellyfinRoutes } from "./routes";
import { JELLYFIN_SETTINGS } from "./settings";

const server = connectMediaServer(jellyfin);

export const stopJellyfin = server.stop;

export const jellyfinModule: ModuleManifest = {
  id: "jellyfin",
  name: "Jellyfin",
  routes: (context) => jellyfinRoutes(context, server.serviceFor(context)),
  nav: [{ href: "/jellyfin", label: "Jellyfin", group: "system" }],
  jobs: [],
  events: server.events,
  settings: { definitions: JELLYFIN_SETTINGS },
};
