import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import { listUnusedDownloads } from "../../core/downloads/unused-downloads";
import { activeLibraries } from "../../core/libraries";
import { createLibraryRepository } from "../../core/library/repository";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { page } from "./responses";
import { normalizeUnusedFilter, unusedDownloadsPage } from "./unused-downloads";

export interface UnusedDownloadsRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
}

/** Read-only list of unused downloads and leftover folders (Issue #169 Step 1). */
export function withUnusedDownloadsRoutes(app: AnyElysia, deps: UnusedDownloadsRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes.get("/queue/unused", async ({ request }): Promise<Response> => {
    const url = new URL(request.url);
    const filter = normalizeUnusedFilter(url.searchParams.get("reason"));
    const report = await listUnusedDownloads({
      db: deps.db,
      library: createLibraryRepository(deps.db),
      downloads: createDownloadRepository(deps.db),
      activeModules: activeLibraries(deps.modules),
    });
    const { timezone } = readCoreSettings(deps.settings);
    return page(
      deps,
      unusedDownloadsPage({ report, filter, timezone }),
      "Unused downloads",
      "/queue",
      200,
      "Downloads not used by the library",
      { href: "/queue", label: "Queue" },
    );
  });
}
