import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import pkg from "../package.json";
import {
  ensureDataDir,
  loadConfig,
  openDatabase,
  createLogger,
  loadMigrations,
  migrationKey,
  runMigrations,
  type Logger,
  type LogFields,
} from "./core";
import { createCevarrApp } from "./create-app";

const CORE_MIGRATIONS_DIR: string = ((): string => {
  // When compiled with `bun compile`, import.meta.dir points into the
  // bundled filesystem ($bunfs) and the migrations files aren't there.
  // Resolve them relative to the executable so the compiled binary can
  // load its shipped migrations directory.
  const [exe] = process.argv;
  const fromExecutable =
    exe === undefined
      ? path.join(import.meta.dir, "../migrations/core")
      : path.join(path.dirname(exe), "migrations", "core");
  if (existsSync(fromExecutable)) {
    return fromExecutable;
  }
  return path.join(import.meta.dir, "../migrations/core");
})();

type ShutdownSignal = "SIGINT" | "SIGTERM";

function fatal(logger: Logger, message: string, fields: LogFields): void {
  logger.error(message, fields);
  process.exitCode = 1;
}

function run(): void {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error) {
    fatal(createLogger({ level: "error" }), "invalid configuration", { error });
    return;
  }

  const logger = createLogger({ level: config.logLevel });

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
    const applied = runMigrations(db, [...loadMigrations("core", CORE_MIGRATIONS_DIR)]);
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

  let app: ReturnType<typeof createCevarrApp>;
  try {
    app = createCevarrApp({
      config,
      logger,
      db,
      version: pkg.version,
      publicDir: path.join(import.meta.dir, "../public"),
    });
  } catch (error) {
    fatal(logger, "invalid module configuration", { error, configPath: config.configPath });
    db.close();
    return;
  }
  try {
    app.app.listen({ hostname: config.host, port: config.port });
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

run();
