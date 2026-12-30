/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { Logger } from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { ALL_MODULES } from "../../src/modules";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function bootTv(): { app: ReturnType<typeof createApp>; db: Database } {
  const database = createTestDatabase("cevarr-bulk-monitor-tv-");
  const { db } = database;
  databases.push(db);
  const logger = quietLogger();
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  runMigrations(db, loadCoreMigrations());
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv"] });
  const config = loadConfig({ cwd: database.directory, env: { CEVARR_DATA_DIR: "." } });
  const metadata = createTmdbClient({ db, settings, logger });
  const library = createLibraryRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(
      manifest.routes({
        db,
        grabDecision: testGrabDecision(db),
        config,
        logger,
        settings,
        metadata,
        library,
        indexers,
        releases,
        downloads,
        downloadsService,
        importPipeline,
        seenReleases: createSeenReleases(db),
      }),
    );
  }
  return { app, db };
}

function seedSeries(db: Database): number[] {
  const library = createLibraryRepository(db);
  const ids: number[] = [];
  for (let i = 1; i <= 2; i += 1) {
    const item = library.upsertItem({
      module: "tv",
      type: "series",
      title: `Series ${i}`,
      sortTitle: `Series ${i}`,
      year: 2000 + i,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: `bulk-tv-${i}`,
      monitor: false,
      rootFolderId: null,
      folderPath: "",
    });
    ids.push(item.id);
  }
  return ids;
}

async function postIds({
  app,
  id,
  ids,
  monitor,
}: {
  app: ReturnType<typeof createApp>;
  id: number;
  ids: readonly number[];
  monitor: boolean;
}): Promise<Response> {
  const body = new URLSearchParams();
  for (const itemId of ids) {
    body.append("ids", String(itemId));
  }
  body.append("monitor", String(monitor));
  const response = await app.handle(
    new Request(`http://localhost/tv/${id}/monitor`, {
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
  return response;
}

describe("bulk monitor / unmonitor", () => {
  test("POST /tv/:id/monitor monitors every selected id", async () => {
    const { app, db } = bootTv();
    const ids = seedSeries(db);

    const [firstId] = ids;
    if (firstId === undefined) throw new Error("expected at least one series");
    const response = await postIds({ app, id: firstId, ids, monitor: true });
    expect(response.status).toBe(303);

    for (const itemId of ids) {
      const row = db.prepare<{ monitor: number }, [number]>("SELECT monitor FROM items WHERE id = ?").get(itemId) as
        | { monitor: number }
        | undefined;
      const value = row === undefined ? -1 : row.monitor;
      expect(value).toBe(1);
    }
  });

  test("POST /tv/:id/monitor unmonitors every selected id", async () => {
    const { app, db } = bootTv();
    const ids = seedSeries(db);
    const library = createLibraryRepository(db);
    for (const itemId of ids) {
      library.updateItemMonitor(itemId, true);
    }

    const [firstId] = ids;
    if (firstId === undefined) throw new Error("expected at least one series");
    const response = await postIds({ app, id: firstId, ids, monitor: false });
    expect(response.status).toBe(303);

    for (const itemId of ids) {
      const row = db.prepare<{ monitor: number }, [number]>("SELECT monitor FROM items WHERE id = ?").get(itemId) as
        | { monitor: number }
        | undefined;
      const value = row === undefined ? -1 : row.monitor;
      expect(value).toBe(0);
    }
  });

  test("list page renders accessible checkboxes and a Select header", async () => {
    const { app, db } = bootTv();
    seedSeries(db);

    const response = await app.handle(new Request("http://localhost/tv?view=list"));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain('<th class="table__num">Select</th>');
    expect(html).toMatch(/aria-label="Select Series 1"/u);
    expect(html).toMatch(/aria-label="Select Series 2"/u);
    const idInputs = html.matchAll(/name="ids" value="\d+" type="checkbox"/gu);
    expect([...idInputs]).toHaveLength(2);
    const labelled = html.matchAll(/<label class="table__check">\s*<input name="ids"/gu);
    expect([...labelled]).toHaveLength(2);
  });
});
