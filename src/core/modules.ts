import type { Database } from "bun:sqlite";
import type { AnyElysia } from "elysia";
import type {
  AppConfig,
  DownloadRepository,
  DownloadService,
  IndexerRegistry,
  ImportPipeline,
  LibraryRepository,
  GrabDecision,
  Logger,
  MetadataProvider,
  Migration,
  ReleasesRepository,
  SettingDefinition,
  SettingsService,
  TvdbClient,
} from "./index";
import type { SeenReleases } from "./seen-releases";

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
    context: ModuleContext,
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
  /** TheTVDB client for the numbering overlay; optional so fakes stay small. */
  readonly tvdb?: TvdbClient;
  readonly library: LibraryRepository;
  readonly indexers: IndexerRegistry;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  readonly importPipeline: ImportPipeline;
  readonly seenReleases: SeenReleases;
  readonly publish?: (event: AppEventName, payload: unknown) => void;
  readonly grabDecision: GrabDecision;
}

// Per-module dependency sets. Each module declares only what it actually uses,
// keeping services and handlers independently testable without the full
// ModuleContext god-object.

export interface TvDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  readonly metadata: MetadataProvider;
  /** TheTVDB client for the numbering overlay; optional so fakes stay small. */
  readonly tvdb?: TvdbClient;
  readonly indexers: IndexerRegistry;
  readonly importPipeline: ImportPipeline;
  readonly settings: SettingsService;
  readonly grabDecision: GrabDecision;
}

export interface MoviesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  readonly metadata: MetadataProvider;
  readonly indexers: IndexerRegistry;
  readonly importPipeline: ImportPipeline;
  readonly settings: SettingsService;
  readonly seenReleases?: SeenReleases;
  readonly grabDecision: GrabDecision;
}

export interface DownloadsDeps {
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService?: DownloadService;
  /**
   * Enabled module manifests (or ids) so the queue empty state can offer the
   * right library. Optional for test fakes; omitted means both libraries.
   */
  readonly modules?: readonly (ModuleManifest | string)[];
}

export interface JobHandlerDeps {
  readonly db: Database;
  readonly indexers: IndexerRegistry;
  readonly releases: ReleasesRepository;
  readonly downloadsService: DownloadService;
  readonly library: LibraryRepository;
  readonly seenReleases: SeenReleases;
  readonly logger: Logger;
  readonly metadata: MetadataProvider;
  readonly settings: SettingsService;
  readonly publish?: (event: AppEventName, payload: unknown) => void;
  readonly grabDecision: GrabDecision;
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
