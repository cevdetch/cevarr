import { moduleForItemType } from "./libraries";
import type { LibraryModule } from "./libraries";
import type { EventSubscription, JobDefinition, ModuleManifest, NavEntry } from "./modules";
import type { SettingDefinition } from "./settings";

export interface ModuleRegistryOptions {
  readonly manifests: readonly ModuleManifest[];
  readonly activeIds: readonly string[];
  /** Settings the app defines itself; module settings must not reuse their keys. */
  readonly appSettings?: readonly SettingDefinition[];
}

export interface ModuleRegistry {
  readonly modules: readonly ModuleManifest[];
  readonly nav: readonly NavEntry[];
  readonly jobs: readonly JobDefinition[];
  readonly events: readonly EventSubscription[];
  /** Definitions of every module, active or not. */
  readonly settings: readonly SettingDefinition[];
}

export class ModuleRegistryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ModuleRegistryError";
  }
}

function indexManifests(manifests: readonly ModuleManifest[]): ReadonlyMap<string, ModuleManifest> {
  const byId = new Map<string, ModuleManifest>();

  for (const manifest of manifests) {
    if (manifest.id.trim() === "") {
      throw new ModuleRegistryError(`Module "${manifest.name}" is missing an id`);
    }
    if (byId.has(manifest.id)) {
      throw new ModuleRegistryError(`Duplicate module id "${manifest.id}"`);
    }
    byId.set(manifest.id, manifest);
  }

  return byId;
}

function validateDependencies(byId: ReadonlyMap<string, ModuleManifest>): void {
  for (const manifest of byId.values()) {
    for (const dependency of manifest.requires ?? []) {
      if (!byId.has(dependency)) {
        throw new ModuleRegistryError(
          `Module "${manifest.id}" requires unknown module "${dependency}"`,
        );
      }
    }
  }
}

function validateNoCycles(byId: ReadonlyMap<string, ModuleManifest>): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (id: string): void => {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      const cycleStart = path.indexOf(id);
      const cycle = [...path.slice(cycleStart), id].join(" -> ");
      throw new ModuleRegistryError(`Module dependency cycle: ${cycle}`);
    }

    visiting.add(id);
    path.push(id);
    for (const dependency of byId.get(id)?.requires ?? []) {
      visit(dependency);
    }
    path.pop();
    visiting.delete(id);
    visited.add(id);
  };

  for (const id of byId.keys()) {
    visit(id);
  }
}

function validateNavigation(byId: ReadonlyMap<string, ModuleManifest>): void {
  const owners = new Map<string, string>();

  for (const manifest of byId.values()) {
    for (const entry of manifest.nav) {
      if (entry.href.trim() === "" || entry.label.trim() === "") {
        throw new ModuleRegistryError(`Module "${manifest.id}" has a nav entry without an href`);
      }
      const owner = owners.get(entry.href);
      if (owner !== undefined) {
        throw new ModuleRegistryError(
          `Duplicate nav path "${entry.href}" in modules "${owner}" and "${manifest.id}"`,
        );
      }
      owners.set(entry.href, manifest.id);
    }
  }
}

function validateLibraries(byId: ReadonlyMap<string, ModuleManifest>): void {
  const owners = new Map<LibraryModule, string>();

  for (const manifest of byId.values()) {
    for (const { itemType } of manifest.libraries ?? []) {
      const library = moduleForItemType(itemType);
      const owner = owners.get(library);
      if (owner !== undefined) {
        throw new ModuleRegistryError(
          `Library "${library}" is owned by modules "${owner}" and "${manifest.id}"`,
        );
      }
      owners.set(library, manifest.id);
    }
  }
}

function mergeSettings(
  manifests: readonly ModuleManifest[],
  appSettings: readonly SettingDefinition[],
): SettingDefinition[] {
  const owners = new Map<string, string>(appSettings.map(({ key }) => [key, "the app settings"]));
  const definitions: SettingDefinition[] = [];

  for (const manifest of manifests) {
    for (const definition of manifest.settings.definitions) {
      const owner = owners.get(definition.key);
      if (owner !== undefined) {
        throw new ModuleRegistryError(
          `Duplicate setting key "${definition.key}" in ${owner} and module "${manifest.id}"`,
        );
      }
      owners.set(definition.key, `module "${manifest.id}"`);
      definitions.push(definition);
    }
  }

  return definitions;
}

function resolveActiveModules(
  byId: ReadonlyMap<string, ModuleManifest>,
  activeIds: readonly string[],
): ModuleManifest[] {
  const active = new Set<string>();
  const modules: ModuleManifest[] = [];

  for (const id of activeIds) {
    if (active.has(id)) {
      throw new ModuleRegistryError(`Duplicate active module id "${id}"`);
    }
    const manifest = byId.get(id);
    if (manifest === undefined) {
      throw new ModuleRegistryError(
        `Unknown module id "${id}" in module configuration: expected one of ${[...byId.keys()].join(", ")}`,
      );
    }
    active.add(id);
    modules.push(manifest);
  }

  for (const manifest of modules) {
    for (const dependency of manifest.requires ?? []) {
      if (!active.has(dependency)) {
        throw new ModuleRegistryError(
          `Module "${manifest.id}" requires "${dependency}", which is not activated`,
        );
      }
    }
  }

  return modules;
}

export function createModuleRegistry(options: ModuleRegistryOptions): ModuleRegistry {
  const byId = indexManifests(options.manifests);
  validateDependencies(byId);
  validateNoCycles(byId);
  validateNavigation(byId);
  validateLibraries(byId);

  const settings = mergeSettings(options.manifests, options.appSettings ?? []);

  const modules = resolveActiveModules(byId, options.activeIds);

  return {
    modules,
    nav: modules.flatMap((manifest) => manifest.nav),
    jobs: modules.flatMap((manifest) => manifest.jobs),
    events: modules.flatMap((manifest) => manifest.events),
    settings,
  };
}
