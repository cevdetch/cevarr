import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { createModuleRegistry, ModuleRegistryError } from "../../src/core/module-registry";
import { runMigrations, type Migration } from "../../src/core/migrations";
import type { ModuleManifest } from "../../src/core/modules";
import { createTestDatabase, type TestDatabase } from "../fixtures/database";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function manifest(id: string, overrides: Partial<ModuleManifest> = {}): ModuleManifest {
  return {
    id,
    name: `${id} module`,
    migrations: [],
    routes: () => new Elysia(),
    nav: [{ href: `/${id}`, label: id }],
    jobs: [],
    events: [],
    settings: { definitions: [] },
    service: { moduleId: id },
    ...overrides,
  };
}

function migration(scope: string, table: string): Migration {
  return {
    scope,
    version: 1,
    name: `${scope}_one`,
    sql: `CREATE TABLE ${table} (id INTEGER)`,
  };
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return row !== null;
}

describe("createModuleRegistry", () => {
  test("activates only configured modules and collects their surface", () => {
    const tvJob = {
      name: "tv.sync",
      intervalMs: 60_000,
      handler: (): Record<string, unknown> => ({}),
    };
    const tvEvent = { event: "item.updated" as const, handler: (): void => undefined };
    const moviesJob = {
      name: "movies.sync",
      intervalMs: 60_000,
      handler: (): Record<string, unknown> => ({}),
    };
    const moviesEvent = { event: "download.completed" as const, handler: (): void => undefined };
    const tv = manifest("tv", {
      nav: [{ href: "/tv", label: "TV" }],
      jobs: [tvJob],
      events: [tvEvent],
    });
    const movies = manifest("movies", {
      nav: [{ href: "/movies", label: "Movies" }],
      jobs: [moviesJob],
      events: [moviesEvent],
    });

    const registry = createModuleRegistry({ manifests: [tv, movies], activeIds: ["movies"] });

    expect(registry.modules.map((module) => module.id)).toEqual(["movies"]);
    expect(registry.nav).toEqual([{ href: "/movies", label: "Movies" }]);
    expect(registry.jobs).toEqual([moviesJob]);
    expect(registry.events).toEqual([moviesEvent]);
    expect(registry.services.get("movies")).toBe(movies.service);
    expect(registry.services.has("tv")).toBe(false);
  });

  test("keeps activation order for mounted modules and navigation", () => {
    const tv = manifest("tv", { nav: [{ href: "/tv", label: "TV" }] });
    const movies = manifest("movies", { nav: [{ href: "/movies", label: "Movies" }] });

    const registry = createModuleRegistry({
      manifests: [tv, movies],
      activeIds: ["movies", "tv"],
    });

    expect(registry.modules.map((module) => module.id)).toEqual(["movies", "tv"]);
    expect(registry.nav.map((entry) => entry.href)).toEqual(["/movies", "/tv"]);
  });

  test("collects migrations from every registered module, including disabled ones", () => {
    const tvMigration = migration("tv", "tv_only");
    const moviesMigration = migration("movies", "movies_only");

    const registry = createModuleRegistry({
      manifests: [
        manifest("tv", { migrations: [tvMigration] }),
        manifest("movies", { migrations: [moviesMigration] }),
      ],
      activeIds: ["movies"],
    });

    expect(registry.migrations).toEqual([tvMigration, moviesMigration]);
  });

  test("runs a disabled module migration", () => {
    const database = createTestDatabase("cevarr-module-migrations-");
    databases.push(database);

    const registry = createModuleRegistry({
      manifests: [manifest("tv", { migrations: [migration("tv", "tv_only")] }), manifest("movies")],
      activeIds: ["movies"],
    });

    const applied = runMigrations(database.db, registry.migrations);

    expect(applied.map((entry) => `${entry.scope}:${entry.version}`)).toEqual(["tv:1"]);
    expect(tableExists(database.db, "tv_only")).toBe(true);
  });

  test("rejects a duplicate module id", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [manifest("tv"), manifest("tv", { nav: [{ href: "/tv-two", label: "TV" }] })],
        activeIds: [],
      }),
    ).toThrow(/duplicate module id "tv"/iu);
  });

  test("rejects a dependency that is not a registered module", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [manifest("tv", { requires: ["movies"] })],
        activeIds: [],
      }),
    ).toThrow(/requires unknown module "movies"/iu);
  });

  test("rejects a dependency cycle", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [
          manifest("tv", { requires: ["movies"] }),
          manifest("movies", { requires: ["tv"] }),
        ],
        activeIds: [],
      }),
    ).toThrow(/dependency cycle/iu);
  });

  test("rejects activating a module whose dependency is not active", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [manifest("tv", { requires: ["movies"] }), manifest("movies")],
        activeIds: ["tv"],
      }),
    ).toThrow(/requires "movies", which is not activated/iu);
  });

  test("rejects an unknown activated module id", () => {
    expect(() =>
      createModuleRegistry({ manifests: [manifest("tv")], activeIds: ["nope"] }),
    ).toThrow(/unknown module id "nope"/iu);
  });

  test("rejects duplicate navigation paths across modules", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [
          manifest("tv", { nav: [{ href: "/media", label: "TV" }] }),
          manifest("movies", { nav: [{ href: "/media", label: "Movies" }] }),
        ],
        activeIds: [],
      }),
    ).toThrow(/duplicate nav path "\/media"/iu);
  });

  test("rejects duplicate navigation paths within one module", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [
          manifest("tv", {
            nav: [
              { href: "/tv", label: "TV" },
              { href: "/tv", label: "Shows" },
            ],
          }),
        ],
        activeIds: [],
      }),
    ).toThrow(/duplicate nav path "\/tv"/iu);
  });

  test("reports registry failures with a dedicated error type", () => {
    expect(() =>
      createModuleRegistry({ manifests: [manifest("tv"), manifest("tv")], activeIds: [] }),
    ).toThrow(ModuleRegistryError);
  });
});
