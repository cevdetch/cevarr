import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { activeLibraries, LIBRARIES, NAV_ORDER_MODULES } from "../../src/core/libraries";
import { createModuleRegistry, ModuleRegistryError } from "../../src/core/module-registry";
import type { ModuleManifest } from "../../src/core/modules";

function manifest(id: string, overrides: Partial<ModuleManifest> = {}): ModuleManifest {
  return {
    id,
    name: `${id} module`,
    routes: () => new Elysia(),
    nav: [{ href: `/${id}`, label: id }],
    jobs: [],
    events: [],
    settings: { definitions: [] },
    ...overrides,
  };
}

describe("createModuleRegistry", () => {
  test("activates only configured modules and collects their surface", () => {
    const tvJob = {
      name: "tv.sync",
      intervalMs: 60_000,
      handler: (): Record<string, unknown> => ({}),
    };
    const tvEvent = { event: "import.finished" as const, handler: (): void => undefined };
    const moviesJob = {
      name: "movies.sync",
      intervalMs: 60_000,
      handler: (): Record<string, unknown> => ({}),
    };
    const moviesEvent = { event: "media.deleted" as const, handler: (): void => undefined };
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

  test("merges the settings of every module, including inactive ones", () => {
    const registry = createModuleRegistry({
      manifests: [
        manifest("tv", { settings: { definitions: [{ key: "tv.sample", default: "a" }] } }),
        manifest("movies", { settings: { definitions: [{ key: "movies.sample", default: "b" }] } }),
      ],
      activeIds: ["movies"],
    });

    expect(registry.settings.map((definition) => definition.key)).toEqual(["tv.sample", "movies.sample"]);
  });

  test("rejects a setting key declared by two modules", () => {
    const settings = { definitions: [{ key: "shared.key", default: "" }] };

    expect(() =>
      createModuleRegistry({
        manifests: [manifest("tv", { settings }), manifest("movies", { settings })],
        activeIds: [],
      }),
    ).toThrow(/duplicate setting key "shared.key" in module "tv" and module "movies"/iu);
  });

  test("rejects a module setting key the app already defines", () => {
    expect(() =>
      createModuleRegistry({
        manifests: [manifest("tv", { settings: { definitions: [{ key: "app.name", default: "" }] } })],
        activeIds: [],
        appSettings: [{ key: "app.name", default: "Cevarr" }],
      }),
    ).toThrow(/duplicate setting key "app.name" in the app settings and module "tv"/iu);
  });

  test("accepts a module without a library", () => {
    const registry = createModuleRegistry({
      manifests: [manifest("subtitles")],
      activeIds: ["subtitles"],
    });

    expect(registry.modules.map((module) => module.id)).toEqual(["subtitles"]);
    expect(registry.modules[0]?.libraries).toBeUndefined();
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
        manifests: [manifest("tv", { requires: ["movies"] }), manifest("movies", { requires: ["tv"] })],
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
    expect(() => createModuleRegistry({ manifests: [manifest("tv")], activeIds: ["nope"] })).toThrow(
      /unknown module id "nope"/iu,
    );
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
    expect(() => createModuleRegistry({ manifests: [manifest("tv"), manifest("tv")], activeIds: [] })).toThrow(
      ModuleRegistryError,
    );
  });
});

describe("libraries of modules", () => {
  test("rejects two modules that own one library", () => {
    const manifests = [
      manifest("tv", { libraries: [LIBRARIES.tv] }),
      manifest("pair", { libraries: [LIBRARIES.music, LIBRARIES.tv] }),
    ];

    expect(() => createModuleRegistry({ manifests, activeIds: [] })).toThrow(
      'Library "tv" is owned by modules "tv" and "pair"',
    );
  });

  test("lists the libraries of the active modules in navigation order", () => {
    const manifests = [
      manifest("pair", { libraries: [LIBRARIES.music, LIBRARIES.tv] }),
      manifest("movies", { libraries: [LIBRARIES.movies] }),
      manifest("subtitles"),
    ];

    expect(activeLibraries(manifests)).toEqual(["tv", "movies", "music"]);
    expect(activeLibraries(manifests.slice(0, 1))).toEqual(["tv", "music"]);
  });

  test("lists every library when the modules are not known", () => {
    expect(activeLibraries()).toEqual(NAV_ORDER_MODULES);
  });

  test("tells two libraries of one item type apart by their id", () => {
    const manifests = [
      manifest("tv", { libraries: [LIBRARIES.tv] }),
      manifest("shows", { libraries: [{ ...LIBRARIES.tv, id: "movies" }] }),
    ];

    expect(() => createModuleRegistry({ manifests, activeIds: [] })).not.toThrow();
    expect(activeLibraries(manifests)).toEqual(["tv", "movies"]);
    expect(activeLibraries(manifests.slice(1))).toEqual(["movies"]);
  });
});
