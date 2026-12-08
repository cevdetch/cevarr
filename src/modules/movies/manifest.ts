import type { ModuleManifest } from "../../core/modules";
import { moviesRoutes } from "./routes";

export const moviesModule: ModuleManifest = {
  id: "movies",
  name: "Movies",
  migrations: [],
  routes: moviesRoutes,
  nav: [{ href: "/movies", label: "Movies" }],
  jobs: [],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "movies" },
};
