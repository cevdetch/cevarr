import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBackups } from "../../src/core/backups";
import { openDatabase } from "../../src/core/db";
import { runMigrations } from "../../src/core/migrations";
import { applyRestore, createRestore } from "../../src/core/restore";
import type { Restore } from "../../src/core/restore";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const NEWER = "The backup is from a newer version of Cevarr. Update Cevarr first.";
const NOT_A_BACKUP = "The file is not a Cevarr backup, or it is damaged.";
const open: TestDatabase[] = [];

interface Fixture {
  readonly db: Database;
  readonly dataDir: string;
  readonly config: {
    readonly dataDir: string;
    readonly databasePath: string;
    readonly configPath: string;
  };
  readonly restore: Restore;
  /** Makes a backup and gives its file. */
  readonly backUp: () => string;
}

function fixture(): Fixture {
  const database = createTestDatabase("cevarr-restore-");
  open.push(database);
  const { db, databasePath, directory: dataDir } = database;
  runMigrations(db, loadCoreMigrations());
  const config = { dataDir, databasePath, configPath: path.join(dataDir, "cevarr.config.json") };
  writeFileSync(config.configPath, '{ "modules": ["tv"] }');
  return {
    db,
    dataDir,
    config,
    restore: createRestore({ db, config, moduleIds: ["movies", "tv"] }),
    backUp: () =>
      path.join(dataDir, "backups", createBackups({ db, config }).create("manual").name),
  };
}

function setNote(db: Database, value: string): void {
  db.run("CREATE TABLE IF NOT EXISTS note (value TEXT)");
  db.run("DELETE FROM note");
  db.run("INSERT INTO note VALUES (?)", [value]);
}

function noteIn(file: string): unknown {
  const db = new Database(file, { readonly: true });
  try {
    return db.query("SELECT value FROM note").get();
  } finally {
    db.close();
  }
}

function changeBackup(file: string, sql: string): void {
  const db = new Database(file);
  db.run(sql);
  db.close();
}

afterEach(() => {
  for (const { close } of open.splice(0)) {
    close();
  }
});

describe("restoring a backup", () => {
  test("puts database and config back at the next start, and keeps what was there", async () => {
    const { db, dataDir, config, restore, backUp } = fixture();
    setNote(db, "old");
    const backup = backUp();
    setNote(db, "new");
    writeFileSync(config.configPath, '{ "modules": ["movies"] }');

    await restore.stage(Bun.file(backup));

    expect(restore.waitingSince()).not.toBeNull();
    expect(statSync(path.join(dataDir, "restore.db")).mode % 0o1000).toBe(0o600);
    expect(db.query("SELECT value FROM note").get()).toEqual({ value: "new" });
    db.close();

    const previous = applyRestore(config)?.previous ?? "";

    expect(noteIn(config.databasePath)).toEqual({ value: "old" });
    expect(readFileSync(config.configPath, "utf8")).toBe('{ "modules": ["tv"] }');
    expect(previous).toEndWith("-restore.db");
    expect(noteIn(path.join(dataDir, "backups", previous))).toEqual({ value: "new" });
    expect(applyRestore(config)).toBeNull();
    const restored = openDatabase(config.databasePath);
    expect(runMigrations(restored, loadCoreMigrations())).toEqual([]);
    restored.close();
  });

  test("takes the place of a damaged database, which is kept as it is", async () => {
    const damaged = "damaged ".repeat(1000);
    const { db, dataDir, config, restore, backUp } = fixture();
    setNote(db, "old");
    await restore.stage(Bun.file(backUp()));
    db.close();
    // SQLite would repair the file from its log.
    rmSync(`${config.databasePath}-wal`, { force: true });
    writeFileSync(config.databasePath, damaged);

    expect(applyRestore(config)).toEqual({ previous: "cevarr-replaced.db" });

    expect(noteIn(config.databasePath)).toEqual({ value: "old" });
    expect(readFileSync(path.join(dataDir, "cevarr-replaced.db"), "utf8")).toBe(damaged);
    expect(existsSync(path.join(dataDir, "cevarr-replaced.config.json"))).toBe(true);
  });

  test("can be cancelled", async () => {
    const { config, restore, backUp } = fixture();
    await restore.stage(Bun.file(backUp()));

    expect(restore.cancel()).toBe(true);
    expect(restore.cancel()).toBe(false);
    expect(restore.waitingSince()).toBeNull();
    expect(applyRestore(config)).toBeNull();
  });

  test("a start removes unfinished copies", () => {
    const { dataDir, config } = fixture();
    writeFileSync(path.join(dataDir, "restore-unfinished-1.db"), "");

    expect(applyRestore(config)).toBeNull();
    expect(existsSync(path.join(dataDir, "restore-unfinished-1.db"))).toBe(false);
  });
});

describe("a file is refused", () => {
  test("when it is not a backup", async () => {
    const { db, dataDir, restore } = fixture();
    const other = path.join(dataDir, "other.db");
    db.run("VACUUM INTO ?", [other]);

    await expect(restore.stage(new Blob(["no database"]))).rejects.toThrow(NOT_A_BACKUP);
    await expect(restore.stage(new Blob([]))).rejects.toThrow(NOT_A_BACKUP);
    await expect(restore.stage(Bun.file(other))).rejects.toThrow(NOT_A_BACKUP);
    expect(restore.waitingSince()).toBeNull();
    expect(readdirSync(dataDir).filter((name) => name.startsWith("restore"))).toEqual([]);
  });

  test("when it is damaged", async () => {
    const { db, restore, backUp } = fixture();
    db.run("CREATE TABLE filler (value BLOB)");
    db.run("INSERT INTO filler VALUES (zeroblob(400000))");
    db.run("CREATE INDEX filler_value ON filler (length(value))");
    const bytes = readFileSync(backUp());

    const cut = new Blob([bytes.subarray(0, -100_000)]);

    await expect(restore.stage(cut)).rejects.toThrow(NOT_A_BACKUP);
  });

  test("when it is from a newer version", async () => {
    const { config, restore, backUp } = fixture();
    const backup = backUp();
    changeBackup(
      backup,
      "INSERT INTO schema_migrations (scope, version, name, applied_at) VALUES ('core', 9999, 'x', '')",
    );
    await expect(restore.stage(Bun.file(backup))).rejects.toThrow(NEWER);

    writeFileSync(config.configPath, '{ "modules": ["games"] }');
    const unknownModule = Bun.file(backUp());
    await expect(restore.stage(unknownModule)).rejects.toThrow(NEWER);
    expect(restore.waitingSince()).toBeNull();
  });

  test("when its config file cannot be read", async () => {
    const { config, restore, backUp } = fixture();
    writeFileSync(config.configPath, "{");

    const backup = Bun.file(backUp());

    await expect(restore.stage(backup)).rejects.toThrow(/Invalid config file/u);
  });
});
