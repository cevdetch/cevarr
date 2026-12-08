import type { Database } from "bun:sqlite";
import type { AnyElysia } from "elysia";
import type { AppConfig } from "./config";
import type { Logger } from "./logging";
import type { Migration } from "./migrations";
import type { MetadataProvider } from "./metadata/types";
import type { LibraryRepository } from "./library/repository";
import type { IndexerRegistry } from "./indexers/registry";
import type { ReleasesRepository } from "./releases/repository";
import type { SettingDefinition, SettingsService } from "./settings";

export interface NavEntry {
  readonly href: string;
  readonly label: string;
}

export interface SettingsSchema {
  readonly definitions: readonly SettingDefinition[];
}

export interface ModuleService {
  readonly moduleId: string;
}

export interface JobDefinition {
  readonly name: string;
  readonly intervalMs?: number;
  readonly cron?: string;
  readonly timeoutMs?: number;
  readonly handler: (context: ModuleContext) => void | Promise<void>;
}

export type AppEventName = "item.updated" | "download.completed" | "import.finished" | "job.failed";

export interface EventSubscription {
  readonly event: AppEventName;
  readonly handler: (payload: unknown) => void | Promise<void>;
}

export interface ModuleContext {
  readonly db: Database;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly library: LibraryRepository;
  readonly indexers: IndexerRegistry;
  readonly releases: ReleasesRepository;
}

export interface ModuleManifest {
  readonly id: string;
  readonly name: string;
  readonly requires?: readonly string[];
  readonly migrations: readonly Migration[];
  readonly routes: (context: ModuleContext) => AnyElysia;
  readonly nav: readonly NavEntry[];
  readonly jobs: readonly JobDefinition[];
  readonly events: readonly EventSubscription[];
  readonly settings: SettingsSchema;
  readonly service: ModuleService;
}
