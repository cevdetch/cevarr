import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createSettingsService } from "../../src/core/settings";
import type { SettingDefinition } from "../../src/core/settings";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshService(definitions: readonly SettingDefinition[]): {
  service: ReturnType<typeof createSettingsService>;
  db: Database;
} {
  const { db } = createTestDatabase("cevarr-settings-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const service = createSettingsService(db, definitions);
  return { service, db };
}

function makeDefinitions(): readonly SettingDefinition[] {
  return [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ] as const;
}

describe("SettingsService", () => {
  test("returns defaults for unset keys", () => {
    const { service } = freshService(makeDefinitions());

    expect(service.get("app.name")).toBe("Cevarr");
    expect(service.get("general.timezone")).toBe("UTC");
    expect(service.get("metadata.tmdbApiKey")).toBe("");
    expect(service.get("unknown.key")).toBeUndefined();
  });

  test("get and set round-trips", () => {
    const { service } = freshService(makeDefinitions());

    service.set("app.name", "My Cevarr");
    expect(service.get("app.name")).toBe("My Cevarr");
    expect(service.get("general.timezone")).toBe("UTC");
  });

  test("persists across service instances sharing the same database", () => {
    const { db, close } = createTestDatabase("cevarr-settings-persist-");
    databases.push(db);

    const definitions = makeDefinitions();
    const first = createSettingsService(db, definitions);
    runMigrations(db, loadCoreMigrations());
    first.set("app.name", "Persisted Name");

    const second = createSettingsService(db, definitions);
    expect(second.get("app.name")).toBe("Persisted Name");

    close();
  });

  test("setting an unknown key throws", () => {
    const { service } = freshService(makeDefinitions());

    expect(() => {
      service.set("bogus.key", "value");
    }).toThrow(/Unknown setting key/u);
  });

  test("getSecret returns the actual value for a secret key", () => {
    const { service } = freshService(makeDefinitions());

    service.set("metadata.tmdbApiKey", "abcdef1234567890");
    expect(service.getSecret("metadata.tmdbApiKey")).toBe("abcdef1234567890");
  });

  test("getSecret returns undefined for non-secret keys and defaults for missing secrets", () => {
    const { service } = freshService(makeDefinitions());

    expect(service.getSecret("app.name")).toBeUndefined();
    expect(service.getSecret("metadata.tmdbApiKey")).toBe("");
  });

  test("mask returns a masked value for a secret key", () => {
    const { service } = freshService(makeDefinitions());

    service.set("metadata.tmdbApiKey", "abcdef1234567890");
    expect(service.mask("metadata.tmdbApiKey")).toBe("************7890");

    service.set("metadata.tmdbApiKey", "abcd");
    expect(service.mask("metadata.tmdbApiKey")).toBe("****");

    service.set("metadata.tmdbApiKey", "");
    expect(service.mask("metadata.tmdbApiKey")).toBeUndefined();
  });

  test("mask returns undefined for non-secret keys", () => {
    const { service } = freshService(makeDefinitions());

    expect(service.mask("app.name")).toBeUndefined();
  });
});
