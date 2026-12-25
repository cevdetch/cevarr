/* eslint-disable import/max-dependencies -- boots the shell and the queue page over one database */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import {
  APP_SETTINGS,
  createApp,
  createDownloadRepository,
  createLibraryRepository,
  createLogger,
  runMigrations,
} from "../../src/core";
import { LIBRARIES } from "../../src/core/libraries";
import type { ModuleManifest } from "../../src/core/modules";
import { createSettingsService } from "../../src/core/settings";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import { testDownloadsService } from "../fixtures/downloads-service";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";
import { addSeries } from "../fixtures/series";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

/** One module that owns two libraries. */
const PAIR: ModuleManifest = {
  id: "pair",
  name: "Pair",
  libraries: [LIBRARIES.music, LIBRARIES.tv],
  routes: () => new Elysia(),
  nav: [],
  jobs: [],
  events: [],
  settings: { definitions: [] },
};

function boot(): {
  get: (path: string) => Promise<string>;
  library: ReturnType<typeof createLibraryRepository>;
} {
  const { db } = createTestDatabase("cevarr-module-libraries-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = testDownloadsService(db, settings, logger);
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService,
      metadata: {} as never,
      nav: [],
      modules: [PAIR],
    }),
  );
  app.use(
    downloadsRoutes({
      logger,
      settings,
      library,
      downloads,
      downloadsService,
      modules: [PAIR],
    }),
  );
  const get = async (path: string): Promise<string> => {
    const response = await app.handle(new Request(`http://localhost${path}`));
    expect(response.status).toBe(200);
    return response.text();
  };
  return { get, library };
}

function addBoth(library: ReturnType<typeof createLibraryRepository>): void {
  addSeries(library, "Wanted Show", ["2020-01-01"]);
  const root = library.addRootFolder("music", "/data/media/music");
  library.upsertItem({
    module: "music",
    type: "album",
    title: "Wanted Album",
    sortTitle: "Wanted Album",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "musicbrainz",
    providerId: "pair-album",
    monitor: true,
    rootFolderId: root.id,
    folderPath: "",
  });
}

describe("a module that owns two libraries", () => {
  test("shows both on the dashboard", async () => {
    const app = boot();
    addBoth(app.library);

    const html = await app.get("/");

    expect(html).toContain('href="/wanted?kind=tv"');
    expect(html).toContain('href="/wanted?kind=music"');
    expect(html).toContain("Wanted Show");
    expect(html).toContain("Wanted Album");
  });

  test("shows both on the wanted page", async () => {
    const app = boot();
    addBoth(app.library);

    const html = await app.get("/wanted");

    expect(html).toContain("Wanted Show");
    expect(html).toContain("Wanted Album");
  });

  test("offers a library of the module when the queue is empty", async () => {
    const app = boot();

    expect(await app.get("/queue")).toContain("Browse TV");
  });
});
