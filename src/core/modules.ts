import type { Database } from "bun:sqlite";
import type { AnyElysia } from "elysia";
import type { SeenReleases } from "./seen-releases";
import type {
  AppConfig,
  DownloadRepository,
  DownloadService,
  IndexerRegistry,
  ImportPipeline,
  LibraryRepository,
  Logger,
  MetadataProvider,
  Migration,
  ModuleContext as ModuleContextType,
  ReleasesRepository,
  SettingDefinition,
  SettingsService,
} from "./index";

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
  readonly handler: (
    context: ModuleContextType,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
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
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  readonly importPipeline: ImportPipeline;
  readonly seenReleases: SeenReleases;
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
