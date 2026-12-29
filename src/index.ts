import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import pkg from "../package.json";
import { createLogger, ensureDataDir, loadConfig, loadMigrations, migrationKey, openDatabase } from "./core";
import type { LogFields, Logger } from "./core";
import { createBackups, migrateSafely } from "./core/backups";
import { fillFileQualities } from "./core/import/file-qualities";
import { applyRestore } from "./core/restore";
import { createCevarrApp } from "./create-app";
import { ALL_MODULES } from "./modules";
import { stopSubtitles } from "./modules/subtitles";
import { runResetPassword } from "./reset-password";

/**
 * Resolve a directory that ships with the app. When compiled with
 * `bun compile`, import.meta.dir points into the bundled filesystem
 * ($bunfs) and the shipped files aren't there, so resolve relative to the
 * executable instead. Falls back to import.meta.dir for source mode.
 */
function resolveDir(relative: string): string {
  const [exe] = process.argv;
  if (exe !== undefined) {
    const fromExecutable = path.join(path.dirname(exe), relative);
    if (existsSync(fromExecutable)) {
      return fromExecutable;
    }
  }
  return path.join(import.meta.dir, `../${relative}`);
}

/** The longest Bun allows. A search is silent until the slowest indexer has answered. */
const IDLE_TIMEOUT_SECONDS = 255;

const CORE_MIGRATIONS_DIR: string = resolveDir("migrations/core");

type ShutdownSignal = "SIGINT" | "SIGTERM";

function fatal(logger: Logger, message: string, fields: LogFields): void {
  logger.error(message, fields);
  process.exitCode = 1;
}

function fillStoredFiles(db: Database, logger: Logger): void {
  const files = fillFileQualities(db);
  if (files > 0) {
    logger.info("file qualities taken from their releases", { files });
  }
}

function run(): void {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig({ moduleIds: ALL_MODULES.map(({ id }) => id) });
  } catch (error) {
    fatal(createLogger({ level: "error" }), "invalid configuration", { error });
    return;
  }

  const logger = createLogger({ level: config.logLevel });

  try {
    if (!ensureDataDir(config)) {
      logger.warn("the data directory belongs to another user, who may read it", {
        dataDir: config.dataDir,
      });
    }
  } catch (error) {
    fatal(logger, "failed to prepare the data directory", { error, dataDir: config.dataDir });
    return;
  }

  try {
    const restored = applyRestore(config);
    if (restored !== null) {
      logger.info("backup restored", { previous: restored.previous });
      config = loadConfig({ moduleIds: ALL_MODULES.map(({ id }) => id) });
    }
  } catch (error) {
    fatal(logger, "failed to restore the backup", { error });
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
    const { applied, backup } = migrateSafely(
      db,
      loadMigrations("core", CORE_MIGRATIONS_DIR),
      createBackups({ db, config }),
    );
    if (backup !== null) {
      logger.info("backup made before updating the database", { name: backup.name });
    }
    if (applied.length > 0) {
      logger.info("migrations applied", {
        migrations: applied.map((migration) => migrationKey(migration)),
      });
    }
    fillStoredFiles(db, logger);
  } catch (error) {
    db.close();
    fatal(logger, "failed to run migrations", { error });
    return;
  }

  let app: ReturnType<typeof createCevarrApp>;
  try {
    app = createCevarrApp({
      config,
      logger,
      db,
      version: pkg.version,
      publicDir: resolveDir("public"),
    });
  } catch (error) {
    fatal(logger, "invalid module configuration", { error, configPath: config.configPath });
    db.close();
    return;
  }
  // Asked for before the first poll, so that it comes before the first import.
  app.importPipeline.removeLeftovers().catch((error: unknown) => {
    logger.error("removing unfinished import files failed", { error });
  });

  try {
    app.app.listen({
      hostname: config.host,
      port: config.port,
      idleTimeout: IDLE_TIMEOUT_SECONDS,
    });
  } catch (error) {
    db.close();
    fatal(logger, "failed to start the server", { error, host: config.host, port: config.port });
    return;
  }

  logger.info("server listening", {
    port: app.app.server?.port ?? config.port,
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

    // First, so that a running subtitle search ends early.
    await stopSubtitles(db);
    app.mediaServers.stop();
    app.notifier.stop();
    await app.scheduler.stop();

    try {
      await app.app.stop();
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

function start(): void {
  if (process.argv[2] !== "reset-password") {
    run();
    return;
  }
  runResetPassword(process.argv[3]).catch((error: unknown) => {
    fatal(createLogger({ level: "error" }), "resetting the password failed", { error });
  });
}

start();
