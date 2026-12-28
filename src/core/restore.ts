import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createBackups } from "./backups";
import { parseModules } from "./config";
import type { AppConfig } from "./config";
import { openDatabase } from "./db";
import { migrationKey } from "./migrations";

type Paths = Pick<AppConfig, "dataDir" | "databasePath" | "configPath">;

export interface Restore {
  /** When the backup that waits for the next start was chosen; null when none waits. */
  readonly waitingSince: () => string | null;
  /** Checks a backup and keeps a copy for the next start; throws with the reason when refused. */
  readonly stage: (backup: Blob) => Promise<void>;
  readonly cancel: () => boolean;
}

const UNFINISHED = "restore-unfinished-";
const NOT_A_BACKUP = "The file is not a Cevarr backup, or it is damaged.";

/** The chosen backup, until the next start puts it in place. */
function stagedPath(config: Paths): string {
  return path.join(config.dataDir, "restore.db");
}

function removeDatabase(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${file}${suffix}`, { force: true });
  }
}

interface Contents {
  readonly config: string | null;
  readonly migrations: readonly string[];
}

function readBackup(file: string): Contents {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    const stored = db
      .query<{ config: string | null }, []>("SELECT config FROM cevarr_backup")
      .get();
    const checks = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    const migrations = db
      .query<{ scope: string; version: number }, []>("SELECT scope, version FROM schema_migrations")
      .all();
    if (stored === null || migrations.length === 0 || checks[0]?.integrity_check !== "ok") {
      throw new Error(NOT_A_BACKUP);
    }
    return { config: stored.config, migrations: migrations.map((row) => migrationKey(row)) };
  } catch (error) {
    throw new Error(NOT_A_BACKUP, { cause: error });
  } finally {
    db?.close();
  }
}

/** Restoring needs a restart: the chosen backup waits in the data folder until then. */
export function createRestore(options: {
  readonly db: Database;
  readonly config: Paths;
  readonly moduleIds: readonly string[];
}): Restore {
  const { db, config, moduleIds } = options;
  const staged = stagedPath(config);

  function check(file: string): void {
    const backup = readBackup(file);
    // The running database has every migration of this version.
    const known = new Set(
      db
        .query<{ scope: string; version: number }, []>(
          "SELECT scope, version FROM schema_migrations",
        )
        .all()
        .map((row) => migrationKey(row)),
    );
    const modules = backup.config === null ? [] : parseModules(backup.config, "in the backup");
    if (
      backup.migrations.some((key) => !known.has(key)) ||
      modules.some((id) => !moduleIds.includes(id))
    ) {
      throw new Error("The backup is from a newer version of Cevarr. Update Cevarr first.");
    }
  }

  return {
    waitingSince: () => (existsSync(staged) ? statSync(staged).mtime.toISOString() : null),
    stage: async (backup) => {
      const unfinished = path.join(config.dataDir, `${UNFINISHED}${crypto.randomUUID()}.db`);
      try {
        // Created first, so that the copy is private from the start.
        writeFileSync(unfinished, "", { mode: 0o600 });
        await Bun.write(unfinished, backup);
        check(unfinished);
        renameSync(unfinished, staged);
      } finally {
        removeDatabase(unfinished);
      }
    },
    cancel: () => {
      const waits = existsSync(staged);
      rmSync(staged, { force: true });
      return waits;
    },
  };
}

/** Keeps the present database: as a backup, or as it is when it is too damaged for one. */
function keepPresent(config: Paths): string {
  try {
    const db = openDatabase(config.databasePath);
    try {
      return createBackups({ db, config }).create("restore").name;
    } finally {
      db.close();
    }
  } catch {
    const kept = path.join(config.dataDir, "cevarr-replaced.db");
    removeDatabase(kept);
    for (const suffix of ["-wal", "-shm", ""]) {
      if (existsSync(`${config.databasePath}${suffix}`)) {
        renameSync(`${config.databasePath}${suffix}`, `${kept}${suffix}`);
      }
    }
    if (existsSync(config.configPath)) {
      copyFileSync(config.configPath, path.join(config.dataDir, "cevarr-replaced.config.json"));
    }
    return path.basename(kept);
  }
}

/**
 * Puts a waiting backup in place, before the database is opened. The backup stays
 * until the last step, so a start that is cut off does it all again.
 */
export function applyRestore(config: Paths): { readonly previous: string | null } | null {
  for (const name of readdirSync(config.dataDir).filter((file) => file.startsWith(UNFINISHED))) {
    rmSync(path.join(config.dataDir, name));
  }
  const staged = stagedPath(config);
  if (!existsSync(staged)) {
    return null;
  }
  const { config: storedConfig } = readBackup(staged);
  const previous = existsSync(config.databasePath) ? keepPresent(config) : null;
  if (storedConfig !== null) {
    const unfinished = `${config.configPath}.tmp-${crypto.randomUUID()}`;
    writeFileSync(unfinished, storedConfig, { mode: 0o600 });
    renameSync(unfinished, config.configPath);
  }
  // These belong to the old database, and would damage the new one.
  rmSync(`${config.databasePath}-wal`, { force: true });
  rmSync(`${config.databasePath}-shm`, { force: true });
  renameSync(staged, config.databasePath);
  return { previous };
}
