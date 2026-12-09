import type { Database } from "bun:sqlite";
import path from "node:path";
import pkg from "../package.json";
import {
  createApp,
  withAuth,
  ensureDataDir,
  loadConfig,
  openDatabase,
  createLogger,
  createModuleRegistry,
  loadMigrations,
  migrationKey,
  runMigrations,
  type AppConfig,
  type Logger,
  type LogFields,
  type ModuleContext,
  type ModuleRegistry,
  createTmdbClient,
  createLibraryRepository,
  createIndexerRegistry,
  createReleasesRepository,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createScheduler,
  createSeenReleases,
} from "./core";
import { createAuthService } from "./core/auth/auth";
import { withAuthRoutes } from "./core/auth/routes";
import { APP_SETTINGS, createSettingsService } from "./core/settings";
import { ALL_MODULES } from "./modules";
import { withShellRoutes } from "./ui/routes";

const CORE_MIGRATIONS_DIR = path.join(import.meta.dir, "../migrations/core");

type ShutdownSignal = "SIGINT" | "SIGTERM";

function fatal(logger: Logger, message: string, fields: LogFields): void {
  logger.error(message, fields);
  process.exitCode = 1;
}

function run(): void {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (error) {
    fatal(createLogger({ level: "error" }), "invalid configuration", { error });
    return;
  }

  const logger = createLogger({ level: config.logLevel });

  let registry: ModuleRegistry;
  try {
    registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: config.modules });
  } catch (error) {
    fatal(logger, "invalid module configuration", { error, configPath: config.configPath });
    return;
  }

  try {
    ensureDataDir(config);
  } catch (error) {
    fatal(logger, "failed to prepare the data directory", { error, dataDir: config.dataDir });
    return;
  }

  let db: Database;
  try {
    db = openDatabase(config.databasePath);
  } catch (error) {
    fatal(logger, "failed to open the database", { error, path: config.databasePath });
    return;
  }

  try {
    const applied = runMigrations(db, [
      ...loadMigrations("core", CORE_MIGRATIONS_DIR),
      ...registry.migrations,
    ]);
    if (applied.length > 0) {
      logger.info("migrations applied", {
        migrations: applied.map((migration) => migrationKey(migration)),
      });
    }
  } catch (error) {
    db.close();
    fatal(logger, "failed to run migrations", { error });
    return;
  }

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
    version: pkg.version,
    publicDir: path.join(import.meta.dir, "../public"),
  });

  try {
    app.use(
      withAuthRoutes(app, {
        db,
        logger,
        appName: settings.get("app.name") ?? "Cevarr",
        setupRequired: () => auth.setupRequired(db),
        createAdmin: async (username, password) => auth.createAdmin(db, username, password),
        authenticate: async (username, password) => auth.authenticate(db, username, password),
        createSession: (userId) => auth.createSession(db, userId),
      }),
    );
  } catch (error) {
    db.close();
    fatal(logger, "failed to mount auth routes", { error });
    return;
  }

  app.use(
    withAuth(app, {
      db,
      logger,
      version: pkg.version,
      setupRequired: () => auth.setupRequired(db),
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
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

  const moduleContext: ModuleContext = {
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

  try {
    app.use(
      withShellRoutes(app, {
        db,
        logger,
        settings,
        metadata,
        nav: registry.nav,
        modules: registry.modules,
        jobs: {
          list: () =>
            scheduler.list().map((job) => ({ name: job.name, intervalMs: job.intervalMs })),
          isRunning: scheduler.isRunning,
          run: async (jobName: string) => scheduler.run(jobName, moduleContext),
          listRuns: scheduler.listRuns,
        },
      }),
    );
  } catch (error) {
    db.close();
    fatal(logger, "failed to mount shell routes", { error });
    return;
  }

  for (const manifest of registry.modules) {
    try {
      app.use(manifest.routes(moduleContext));
    } catch (error) {
      db.close();
      fatal(logger, "failed to mount module", { error, module: manifest.id });
      return;
    }
  }

  scheduler.start(moduleContext);

  try {
    app.listen({ hostname: config.host, port: config.port });
  } catch (error) {
    db.close();
    fatal(logger, "failed to start the server", { error, host: config.host, port: config.port });
    return;
  }

  logger.info("server listening", {
    port: app.server?.port ?? config.port,
    dataDir: config.dataDir,
    version: pkg.version,
  });

  let shuttingDown = false;

  const shutdown = async (signal: ShutdownSignal): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("shutting down", { signal });

    scheduler.stop();

    try {
      await app.stop();
      db.close();
      logger.info("shutdown complete", { signal });
    } catch (error) {
      logger.error("shutdown failed", { error, signal });
      process.exitCode = 1;
    }
  };

  process.on("SIGINT", (): void => {
    shutdown("SIGINT").catch((error: unknown) => {
      logger.error("shutdown failed", { error, signal: "SIGINT" });
      process.exitCode = 1;
    });
  });

  process.on("SIGTERM", (): void => {
    shutdown("SIGTERM").catch((error: unknown) => {
      logger.error("shutdown failed", { error, signal: "SIGTERM" });
      process.exitCode = 1;
    });
  });
}

run();
