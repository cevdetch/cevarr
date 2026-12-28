import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import {
  createBackups,
  dailyBackupError,
  dailyBackupJob,
  migrateSafely,
} from "../../src/core/backups";
import type { Backups } from "../../src/core/backups";
import { runMigrations } from "../../src/core/migrations";
import type { ModuleContext } from "../../src/core/modules";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const MINUTE = 60_000;
const open: TestDatabase[] = [];

interface Fixture {
  readonly db: Database;
  readonly dataDir: string;
  readonly folder: string;
  readonly backups: Backups;
  readonly config: { readonly dataDir: string; readonly configPath: string };
}

function fixture(): Fixture {
  const database = createTestDatabase("cevarr-backups-");
  open.push(database);
  const { db, directory: dataDir } = database;
  runMigrations(db, loadCoreMigrations());
  const config = { dataDir, configPath: path.join(dataDir, "cevarr.config.json") };
  return {
    db,
    dataDir,
    folder: path.join(dataDir, "backups"),
    backups: createBackups({ db, config }),
    config,
  };
}

function blockFolder(folder: string): void {
  writeFileSync(folder, "a file where the folder should be");
}

afterEach(() => {
  setSystemTime();
  for (const { close } of open.splice(0)) {
    close();
  }
});

describe("a backup", () => {
  test("holds the database and the config file, but no session", async () => {
    const { db, folder, backups, config } = fixture();
    writeFileSync(config.configPath, '{ "modules": ["tv"] }');
    const { sessionId } = await createAuthService().createAdmin(db, "admin", "right-secret");

    const { name, size } = backups.create("manual");

    const file = path.join(folder, name);
    const copy = new Database(file, { readonly: true });
    expect(copy.query("SELECT username FROM users").all()).toEqual([{ username: "admin" }]);
    expect(copy.query("SELECT id FROM sessions").all()).toEqual([]);
    expect(copy.query("SELECT config FROM cevarr_backup").all()).toEqual([
      { config: '{ "modules": ["tv"] }' },
    ]);
    expect(copy.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    copy.close();
    expect(readFileSync(file).includes(sessionId)).toBe(false);
    expect(size).toBe(statSync(file).size);
    expect(db.query("SELECT id FROM sessions").all()).toEqual([{ id: sessionId }]);
  });

  test("is private, and nothing else is left in the folder", () => {
    const { folder, backups } = fixture();
    mkdirSync(folder);
    writeFileSync(path.join(folder, "cevarr-old.db.unfinished"), "");

    const { name } = backups.create("daily");

    expect(readdirSync(folder)).toEqual([name]);
    expect(statSync(folder).mode % 0o1000).toBe(0o700);
    expect(statSync(path.join(folder, name)).mode % 0o1000).toBe(0o600);
  });

  test("can be made of a database that was a backup itself", () => {
    const { folder, backups, dataDir } = fixture();
    const db = new Database(path.join(folder, backups.create("manual").name));
    const configPath = path.join(dataDir, "none.json");

    const again = createBackups({ db, config: { dataDir, configPath } }).create("update");

    db.close();
    expect(again.kind).toBe("update");
  });

  test("the last seven of each kind are kept, newest first", () => {
    const { backups } = fixture();
    const start = Date.parse("2026-01-01T00:00:00Z");
    setSystemTime(start);
    backups.create("manual");
    for (let day = 1; day <= 8; day += 1) {
      setSystemTime(start + day * 24 * 60 * MINUTE);
      backups.create("daily");
    }

    const entries = backups.list();

    expect(entries.map((entry) => entry.kind)).toEqual([
      ...Array.from({ length: 7 }, () => "daily" as const),
      "manual",
    ]);
    expect(entries[0]?.createdAt).toBe("2026-01-09T00:00:00.000Z");
    expect(entries[6]?.createdAt).toBe("2026-01-03T00:00:00.000Z");
  });

  test("only a listed backup is found or removed", () => {
    const { backups, dataDir } = fixture();
    const { name } = backups.create("manual");

    for (const other of ["../cevarr.db", "cevarr.db", name.replace("manual", "other"), ""]) {
      expect(backups.pathOf(other)).toBeNull();
      expect(backups.remove(other)).toBe(false);
    }
    expect(existsSync(path.join(dataDir, "cevarr.db"))).toBe(true);
    expect(backups.remove(name)).toBe(true);
    expect(backups.list()).toEqual([]);
  });
});

describe("the daily job", () => {
  test("makes one backup a day, whatever others there are", async () => {
    const { db, backups, config } = fixture();
    const logger = { info: (): void => undefined };
    const context = { db, config, logger } as unknown as ModuleContext;
    const start = Date.parse("2026-01-01T00:00:00Z");
    const made: boolean[] = [];
    backups.create("manual");
    for (const hour of [0, 1, 23, 24]) {
      setSystemTime(start + hour * 60 * MINUTE);
      // eslint-disable-next-line eslint/no-await-in-loop -- one after the other, as the clock moves
      const { created } = await dailyBackupJob.handler(context);
      made.push(created !== null);
    }

    expect(made).toEqual([true, false, false, true]);
  });

  test("its last finished run tells whether it failed", () => {
    const { db } = fixture();
    const record = (status: string, error: string | null): void => {
      db.prepare(
        `INSERT INTO job_runs (job_name, started_at, status, error, stats, created_at)
         VALUES ('backups.daily', '', ?, ?, '{}', '')`,
      ).run(status, error);
    };

    expect(dailyBackupError(db)).toBeNull();
    record("failed", "disk full");
    record("running", null);
    expect(dailyBackupError(db)).toBe("disk full");
    record("success", null);
    expect(dailyBackupError(db)).toBeNull();
  });
});

describe("updating the database", () => {
  const added = { scope: "core", version: 9999, name: "added", sql: "CREATE TABLE added (id)" };

  test("backs up a database in use before new migrations", () => {
    const { db, folder, backups } = fixture();

    const { applied, backup } = migrateSafely(db, [...loadCoreMigrations(), added], backups);

    expect(applied).toEqual([added]);
    const copy = new Database(path.join(folder, backup?.name ?? ""), { readonly: true });
    expect(copy.query("SELECT 1 FROM sqlite_master WHERE name = 'added'").all()).toEqual([]);
    copy.close();
  });

  test("makes none for a new database or without new migrations", () => {
    const database = createTestDatabase("cevarr-backups-");
    open.push(database);
    const { db, directory: dataDir } = database;
    const backups = createBackups({
      db,
      config: { dataDir, configPath: path.join(dataDir, "cevarr.config.json") },
    });

    expect(migrateSafely(db, loadCoreMigrations(), backups).applied).not.toEqual([]);
    expect(migrateSafely(db, loadCoreMigrations(), backups)).toEqual({ applied: [], backup: null });
    expect(backups.list()).toEqual([]);
  });

  test("changes nothing when one of the migrations fails", () => {
    const { db, backups } = fixture();
    const broken = { ...added, version: 10_000, name: "broken", sql: "CREATE nonsense" };

    expect(() => migrateSafely(db, [...loadCoreMigrations(), added, broken], backups)).toThrow();

    expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'added'").all()).toEqual([]);
    expect(backups.list().map((backup) => backup.kind)).toEqual(["update"]);
  });

  test("changes nothing when the backup fails", () => {
    const { db, folder, backups } = fixture();
    blockFolder(folder);

    expect(() => migrateSafely(db, [...loadCoreMigrations(), added], backups)).toThrow(
      /the database was not updated/u,
    );
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'added'").all()).toEqual([]);
  });
});
