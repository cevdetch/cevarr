import type { ModuleManifest } from "../../core/modules";
import { tvRoutes } from "./routes";

export const tvModule: ModuleManifest = {
  id: "tv",
  name: "TV",
  migrations: [],
  routes: tvRoutes,
  nav: [{ href: "/tv", label: "TV" }],
  jobs: [],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "tv" },
};
