import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface Migration {
  readonly scope: string;
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface RunMigrationsOptions {
  readonly now?: () => Date;
}

export function migrationKey(migration: Pick<Migration, "scope" | "version">): string {
  return `${migration.scope}:${migration.version}`;
}

const MIGRATION_FILE_PATTERN = /^(?<version>\d+)_(?<name>[a-z0-9_-]+)\.sql$/u;

const SCHEMA_MIGRATIONS_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    scope TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (scope, version)
  )
`;

function defaultNow(): Date {
  return new Date();
}

function compareMigrations(left: Migration, right: Migration): number {
  if (left.scope !== right.scope) {
    if (left.scope === "core") {
      return -1;
    }
    if (right.scope === "core") {
      return 1;
    }
    return left.scope < right.scope ? -1 : 1;
  }
  return left.version - right.version;
}

function validateMigrations(migrations: readonly Migration[]): void {
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(`Invalid migration version ${migrationKey(migration)}`);
    }
    if (migration.scope.trim() === "" || migration.name.trim() === "") {
      throw new Error(`Migration ${migrationKey(migration)} needs a scope and name`);
    }
  }
}

function orderMigrations(migrations: readonly Migration[]): Migration[] {
  validateMigrations(migrations);
  const ordered = migrations.toSorted(compareMigrations);

  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (
      previous !== undefined &&
      current !== undefined &&
      previous.scope === current.scope &&
      previous.version === current.version
    ) {
      throw new Error(`Duplicate migration ${migrationKey(current)}`);
    }
  }

  return ordered;
}

export function loadMigrations(scope: string, directory: string): Migration[] {
  const migrations: Migration[] = [];
  const versions = new Set<number>();

  for (const file of readdirSync(directory)) {
    if (!file.endsWith(".sql")) {
      continue;
    }

    const match = MIGRATION_FILE_PATTERN.exec(file);
    if (match === null) {
      throw new Error(`Invalid migration filename "${file}" in ${directory}`);
    }

    const versionText = match.groups?.version;
    const name = match.groups?.name;
    if (versionText === undefined || name === undefined) {
      throw new Error(`Invalid migration filename "${file}" in ${directory}`);
    }

    const version = Math.trunc(Number(versionText));
    if (versions.has(version)) {
      throw new Error(`Duplicate migration version ${scope}:${version} in ${directory}`);
    }
    versions.add(version);

    migrations.push({
      scope,
      version,
      name,
      sql: readFileSync(path.join(directory, file), "utf8"),
    });
  }

  return migrations.toSorted(compareMigrations);
}

/** The migrations still to run, in order; `inUse` when others ran before. */
export function pendingMigrations(
  db: Readonly<Database>,
  migrations: readonly Migration[],
): { readonly pending: readonly Migration[]; readonly inUse: boolean } {
  db.run(SCHEMA_MIGRATIONS_SQL);

  const applied = new Set<string>();

  const rows = db.query<{ scope: string; version: number }, []>("SELECT scope, version FROM schema_migrations").all();
  for (const row of rows) {
    applied.add(migrationKey(row));
  }
  return {
    pending: orderMigrations(migrations).filter((migration) => !applied.has(migrationKey(migration))),
    inUse: applied.size > 0,
  };
}

function pragmaValue(db: Readonly<Database>, name: string): number {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get();
  return Number(row === null ? 0 : Object.values(row)[0]);
}

export function runMigrations(
  db: Readonly<Database>,
  migrations: readonly Migration[],
  options: RunMigrationsOptions = {},
): Migration[] {
  if (db.inTransaction) {
    throw new Error("runMigrations cannot run inside an open transaction");
  }
  const now = options.now ?? defaultNow;
  const { pending } = pendingMigrations(db, migrations);
  if (pending.length === 0) {
    return [];
  }
  // PRAGMA foreign_keys is a no-op inside a transaction, so toggle it around the batch.
  const foreignKeys = pragmaValue(db, "foreign_keys");
  if (foreignKeys !== 0) {
    db.run("PRAGMA foreign_keys = OFF");
  }
  try {
    const applyAll = db.transaction((): Migration[] => {
      const newlyApplied: Migration[] = [];
      for (const migration of pending) {
        db.run(migration.sql);
        db.query<unknown, [string, number, string, string]>(
          "INSERT INTO schema_migrations (scope, version, name, applied_at) VALUES (?, ?, ?, ?)",
        ).run(migration.scope, migration.version, migration.name, now().toISOString());
        newlyApplied.push(migration);
      }
      const broken = db.query<unknown, []>("PRAGMA foreign_key_check").all();
      if (broken.length > 0) {
        throw new Error(`Migration failed foreign key check: ${JSON.stringify(broken)}`);
      }
      return newlyApplied;
    });
    return applyAll();
  } finally {
    if (foreignKeys !== 0) {
      db.run("PRAGMA foreign_keys = ON");
    }
  }
}
