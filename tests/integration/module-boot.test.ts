/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import {
  APP_SETTINGS,
  createApp,
  createDownloadRepository,
  createLibraryRepository,
  createLogger,
  createModuleRegistry,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { ModuleManifest } from "../../src/core/modules";
import { ALL_MODULES } from "../../src/modules";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

const subtitles: ModuleManifest = {
  id: "subtitles",
  name: "Subtitles",
  routes: () => new Elysia(),
  nav: [{ href: "/subtitles", label: "Subtitles" }],
  jobs: [],
  events: [],
  settings: { definitions: [] },
};

function bootApp(activeIds: readonly string[]): ReturnType<typeof createApp> {
  const { db } = createTestDatabase("cevarr-module-boot-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const registry = createModuleRegistry({
    manifests: [...ALL_MODULES, subtitles],
    activeIds,
  });
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      metadata: {} as never,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  app.use(
    downloadsRoutes({
      logger,
      settings,
      library: createLibraryRepository(db),
      downloads: createDownloadRepository(db),
      modules: registry.modules,
    }),
  );
  return app;
}

describe("a module without a library", () => {
  test.each([
    { label: "next to movies", activeIds: ["movies", "subtitles"] },
    { label: "as the only module", activeIds: ["subtitles"] },
  ])("core pages answer $label", async ({ activeIds }) => {
    const app = bootApp(activeIds);

    const statuses = await Promise.all(
      ["/", "/queue", "/settings", "/search", "/scan"].map(async (page) => {
        const response = await app.handle(new Request(`http://localhost${page}`));
        return [page, response.status];
      }),
    );

    expect(statuses).toEqual([
      ["/", 200],
      ["/queue", 200],
      ["/settings", 200],
      ["/search", 200],
      ["/scan", 200],
    ]);
  });
});
