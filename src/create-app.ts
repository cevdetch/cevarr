import type { AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import {
  createApp,
  withAuth,
  createModuleRegistry,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createReleasesRepository,
  createSeenReleases,
  createTmdbClient,
  type AppConfig,
  type Logger,
} from "./core";
import { createAuthService } from "./core/auth/auth";
import { withAuthRoutes } from "./core/auth/routes";
import { APP_SETTINGS, createSettingsService } from "./core/settings";
import { createScheduler, type JobRegistry } from "./core/scheduler";
import { ALL_MODULES } from "./modules";
import { withShellRoutes } from "./ui/routes";

export interface CreateCevarrAppDeps {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly db: Database;
  readonly version: string;
  readonly publicDir: string;
}

export interface CevarrApp {
  readonly app: AnyElysia;
  readonly db: Database;
  readonly logger: Logger;
  readonly scheduler: JobRegistry;
}

export function createCevarrApp(deps: CreateCevarrAppDeps): CevarrApp {
  const { config, logger, db, version, publicDir } = deps;

  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: config.modules,
  });

  const auth = createAuthService();
  const settings = createSettingsService(db, [
    ...APP_SETTINGS,
    { key: "indexers.maxConcurrentSearches", default: "3" },
    { key: "indexers.searchTimeoutMs", default: "15000" },
    { key: "indexers.disableAfterFailures", default: "3" },
    { key: "indexers.resultCacheMs", default: "60000" },
  ]);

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
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
  });

  const app = createApp({
    db,
    logger,
    version,
    publicDir,
  });

  app.use(
    withAuthRoutes(app, {
      db,
      logger,
      appName: settings.get("app.name") ?? "Cevarr",
      setupRequired: () => auth.setupRequired(db),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      authenticate: async (username, password) => auth.authenticate(db, username, password),
      createSession: (userId) => auth.createSession(db, userId),
    }),
  );

  app.use(
    withAuth(app, {
      db,
      logger,
      version,
      setupRequired: () => auth.setupRequired(db),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
      authenticate: async (username, password) => auth.authenticate(db, username, password),
      createSession: (userId) => auth.createSession(db, userId),
      getSession: (sessionId) => auth.getSession(db, sessionId),
      rotateSession: (sessionId, userId) => auth.rotateSession(db, sessionId, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );

  const seenReleases = createSeenReleases(db);

  const moduleContext = {
    db,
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
    seenReleases,
  };

  const scheduler = createScheduler({ db, logger });
  for (const job of registry.jobs) {
    scheduler.register(job);
  }

  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
      jobs: {
        list: () => scheduler.list().map((job) => ({ name: job.name, intervalMs: job.intervalMs })),
        isRunning: scheduler.isRunning,
        // eslint-disable-next-line eslint/require-await -- returns a promise; Elysia awaits it
        run: async (jobName: string) => scheduler.run(jobName, moduleContext),
        listRuns: scheduler.listRuns,
      },
    }),
  );

  for (const manifest of registry.modules) {
    app.use(manifest.routes(moduleContext));
  }

  scheduler.start(moduleContext);

  return { app, db, logger, scheduler };
}
