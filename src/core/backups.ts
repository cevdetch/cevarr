import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config";
import { pendingMigrations, runMigrations } from "./migrations";
import type { Migration } from "./migrations";
import type { JobDefinition } from "./modules";

const KINDS = ["daily", "manual", "update", "restore"] as const;

/** What a backup was made for: the day, a press of the button, an update of the database or a restore. */
export type BackupKind = (typeof KINDS)[number];

export interface Backup {
  readonly name: string;
  readonly kind: BackupKind;
  readonly createdAt: string;
  readonly size: number;
}

export interface Backups {
  readonly create: (kind: BackupKind) => Backup;
  /** Newest first. */
  readonly list: () => readonly Backup[];
  /** The file of a listed backup; null for any other name. */
  readonly pathOf: (name: string) => string | null;
  readonly remove: (name: string) => boolean;
}

/** Of each kind. */
export const KEPT_BACKUPS = 7;

const DAILY_BACKUP_JOB = "backups.daily";

/** A little under a day, so that the backup does not come later every day. */
const DAILY_AFTER_MS = 23.5 * 60 * 60 * 1000;

const FILE_NAME =
  /^cevarr-(?<day>\d{4}-\d{2}-\d{2})T(?<hour>\d{2})(?<minute>\d{2})(?<second>\d{2})Z-(?<kind>[a-z]+)\.db$/u;
const UNFINISHED = ".unfinished";

function fileName(kind: BackupKind, now: Date): string {
  const time = now
    .toISOString()
    .replace(/\.\d+Z$/u, "Z")
    .replaceAll(":", "");
  return `cevarr-${time}-${kind}.db`;
}

function readName(name: string): Pick<Backup, "name" | "kind" | "createdAt"> | null {
  const groups = FILE_NAME.exec(name)?.groups ?? {};
  const { day = "", hour = "", minute = "", second = "" } = groups;
  const kind = KINDS.find((known) => known === groups.kind);
  if (kind === undefined) {
    return null;
  }
  return {
    name,
    kind,
    createdAt: `${day}T${hour}:${minute}:${second}.000Z`,
  };
}

/** Takes the sign-ins out of the copy and puts the config file in. */
function finishCopy(file: string, configPath: string): void {
  const copy = new Database(file);
  try {
    // Overwrites what is deleted: otherwise the session ids stay readable in the file.
    copy.run("PRAGMA secure_delete = ON");
    copy.transaction((): void => {
      if (copy.query("SELECT 1 FROM sqlite_master WHERE name = 'sessions'").get() !== null) {
        copy.run("DELETE FROM sessions");
      }
      // A database put back by hand brings the table of its own backup along.
      copy.run("DROP TABLE IF EXISTS cevarr_backup");
      copy.run("CREATE TABLE cevarr_backup (config TEXT)");
      const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
      copy.prepare("INSERT INTO cevarr_backup (config) VALUES (?)").run(config);
    })();
  } finally {
    copy.close();
  }
}

/** Backups are single files in `<data>/backups`: a copy of the database with the config file in it. */
export function createBackups(options: {
  readonly db: Database;
  readonly config: Pick<AppConfig, "dataDir" | "configPath">;
}): Backups {
  const { db, config } = options;
  const directory = path.join(config.dataDir, "backups");

  function list(): Backup[] {
    if (!existsSync(directory)) {
      return [];
    }
    return readdirSync(directory)
      .flatMap((name) => {
        const known = readName(name);
        return known === null
          ? []
          : [{ ...known, size: statSync(path.join(directory, name)).size }];
      })
      .toSorted((left, right) => right.name.localeCompare(left.name));
  }

  function pathOf(name: string): string | null {
    const file = path.join(directory, name);
    return readName(name) !== null && existsSync(file) ? file : null;
  }

  function remove(name: string): boolean {
    const file = pathOf(name);
    if (file === null) {
      return false;
    }
    rmSync(file);
    return true;
  }

  function create(kind: BackupKind): Backup {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    chmodSync(directory, 0o700);
    for (const leftover of readdirSync(directory).filter((name) => name.includes(UNFINISHED))) {
      rmSync(path.join(directory, leftover));
    }

    const name = fileName(kind, new Date());
    const file = path.join(directory, name);
    const unfinished = `${file}${UNFINISHED}`;
    try {
      // Created first, so that the copy is private from the start.
      writeFileSync(unfinished, "", { mode: 0o600 });
      db.prepare("VACUUM INTO ?").run(unfinished);
      finishCopy(unfinished, config.configPath);
      renameSync(unfinished, file);
    } catch (error) {
      rmSync(unfinished, { force: true });
      throw error;
    }

    const backups = list();
    for (const old of backups.filter((backup) => backup.kind === kind).slice(KEPT_BACKUPS)) {
      remove(old.name);
    }
    const created = backups.find((backup) => backup.name === name);
    if (created === undefined) {
      throw new Error(`The backup ${name} is gone`);
    }
    return created;
  }

  return { create, list, pathOf, remove };
}

export const dailyBackupJob: JobDefinition = {
  name: DAILY_BACKUP_JOB,
  label: "Backups: make one a day",
  // Asked often: a timer of a day would never end on a machine that is off at night.
  intervalMs: 15 * 60 * 1000,
  handler: (context): Record<string, unknown> => {
    const backups = createBackups(context);
    const newest = backups.list().find((backup) => backup.kind === "daily");
    if (newest !== undefined && Date.now() - Date.parse(newest.createdAt) < DAILY_AFTER_MS) {
      return { created: null };
    }
    const { name, size } = backups.create("daily");
    context.logger.info("backup made", { name, size });
    return { created: name };
  },
};

/** Why the last daily backup failed; null when it worked or none was tried. */
export function dailyBackupError(db: Readonly<Database>): string | null {
  const last = db
    .query<{ status: string; error: string | null }, [string]>(
      `SELECT status, error FROM job_runs
       WHERE job_name = ? AND status <> 'running' ORDER BY id DESC LIMIT 1`,
    )
    .get(DAILY_BACKUP_JOB);
  return last?.status === "failed" ? (last.error ?? "unknown error") : null;
}

/**
 * Runs the new migrations. A database that is already in use is backed up first,
 * and stays as it is when that or one of the migrations fails.
 */
export function migrateSafely(
  db: Database,
  migrations: readonly Migration[],
  backups: Backups,
): { readonly applied: readonly Migration[]; readonly backup: Backup | null } {
  const { pending, inUse } = pendingMigrations(db, migrations);
  let backup: Backup | null = null;
  if (inUse && pending.length > 0) {
    try {
      backup = backups.create("update");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`No backup could be made, so the database was not updated: ${reason}`, {
        cause: error,
      });
    }
  }
  // All or none: a start that is tried again and again then backs up the same database each time,
  // not one that is half updated.
  const applied = db.transaction(() => runMigrations(db, migrations))();
  return { applied, backup };
}
