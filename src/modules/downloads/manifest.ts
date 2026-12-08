import type { ModuleManifest } from "../../core/modules";
import { downloadsRoutes } from "./routes";

export const downloadsModule: ModuleManifest = {
  id: "downloads",
  name: "Downloads",
  migrations: [],
  routes: downloadsRoutes,
  nav: [{ href: "/queue", label: "Queue" }],
  jobs: [
    {
      name: "downloads.poll",
      intervalMs: 10_000,
      handler: async (context): Promise<Record<string, unknown>> => {
        await context.downloadsService.poll();
        return {};
      },
    },
  ],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "downloads" },
};
