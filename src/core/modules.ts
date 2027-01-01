import type { Database } from "bun:sqlite";
import type { AnyElysia } from "elysia";
import type {
  AppConfig,
  DownloadRepository,
  DownloadService,
  GrabDecision,
  ImportPipeline,
  IndexerRegistry,
  LibraryRepository,
  Logger,
  MetadataProvider,
  ReleasesRepository,
  SettingDefinition,
  SettingsService,
  TvdbClient,
} from "./index";
import type { BookSources } from "./books/client";
import type { BookCovers } from "./books/covers";
import type { CoverArt } from "./metadata/cover-art";
import type { MusicBrainzClient } from "./metadata/musicbrainz";
import type { LibraryDefinition, LibraryModule } from "./libraries";
import type { OldApp } from "./library/migrate/types";
import type { LibraryScanner } from "./library/scan/scanner";
import type { ProblemReason } from "./requests/reports";
import type { RequestSource } from "./requests/types";
import type { SeenReleases } from "./seen-releases";

export { libraryFor } from "./libraries";

export type NavGroup = "library" | "activity" | "system";

export interface NavEntry {
  readonly href: string;
  readonly label: string;
  /** Sidebar group; Library when unset. */
  readonly group?: NavGroup;
}

export interface SettingsSchema {
  readonly definitions: readonly SettingDefinition[];
}

export interface JobDefinition {
  readonly name: string;
  /** What the job does, in words, for the Jobs page. */
  readonly label?: string;
  readonly intervalMs?: number;
  readonly cron?: string;
  readonly timeoutMs?: number;
  readonly handler: (context: ModuleContext) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

/** Payload of every published event, by event name. */
export interface AppEvents {
  /** An import's rows are committed and its files are in the library. */
  readonly "import.finished": {
    readonly itemId: number;
    readonly mediaFileIds: readonly number[];
    /** Old library files the import replaced. */
    readonly removedPaths: readonly string[];
    /** The file or folder that was imported; it may be gone after this event. */
    readonly sourcePath: string;
    /** Where each new library file was taken from. */
    readonly sources: readonly { readonly mediaFileId: number; readonly path: string }[];
  };
  /** Library files were deleted, with their item or on their own. */
  readonly "media.deleted": {
    readonly itemId: number;
    readonly paths: readonly string[];
  };
  /** Files are back in the library from the recycle folder. */
  readonly "media.restored": {
    readonly itemId: number;
    readonly paths: readonly string[];
  };
  /** Library files got another path, each with everything that is known of it. */
  readonly "media.moved": {
    readonly itemId: number;
    readonly files: readonly { readonly from: string; readonly to: string }[];
  };
  /** A download failed and nothing took its place. */
  readonly "download.failed": { readonly downloadId: number };
  /** A finished download was refused by the automatic import, for this reason for the first time. */
  readonly "import.blocked": { readonly downloadId: number; readonly reason: string };
  /** A member asked for a title. */
  readonly "request.made": {
    readonly library: LibraryModule;
    readonly title: string;
    readonly year: number | null;
    readonly member: string;
    /** It needed no decision of the admin. */
    readonly approved: boolean;
  };
  /** A member reported a problem with a title. */
  readonly "problem.reported": {
    readonly library: LibraryModule;
    readonly title: string;
    readonly year: number | null;
    readonly seasonNumber: number | null;
    readonly episodeNumber: number | null;
    readonly reason: ProblemReason;
    readonly note: string;
    readonly member: string;
  };
  /** Subtitle files were written beside videos or removed. */
  readonly "subtitles.changed": {
    readonly itemId: number;
    readonly paths: readonly string[];
  };
}

export type AppEventName = keyof AppEvents;

export type PublishEvent = <Name extends AppEventName>(event: Name, payload: AppEvents[Name]) => void;

export type EventSubscription<Name extends AppEventName = AppEventName> = {
  [Event in Name]: {
    readonly event: Event;
    readonly handler: (payload: AppEvents[Event], context: ModuleContext) => void | Promise<void>;
  };
}[Name];

export interface ModuleContext {
  readonly db: Database;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  /** TheTVDB client for the numbering overlay; optional so fakes stay small. */
  readonly tvdb?: TvdbClient;
  /** The sources of the music module; optional so fakes stay small. */
  readonly musicbrainz?: MusicBrainzClient;
  readonly coverArt?: CoverArt;
  /** The sources of the books module; optional so fakes stay small. */
  readonly bookSources?: BookSources;
  readonly bookCovers?: BookCovers;
  readonly library: LibraryRepository;
  readonly indexers: IndexerRegistry;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  readonly importPipeline: ImportPipeline;
  readonly seenReleases: SeenReleases;
  readonly publish?: PublishEvent;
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
  readonly publish?: PublishEvent;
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
  readonly publish?: PublishEvent;
}

export type MusicDeps = Pick<
  ModuleContext,
  | "db"
  | "logger"
  | "settings"
  | "library"
  | "indexers"
  | "releases"
  | "downloads"
  | "downloadsService"
  | "seenReleases"
  | "grabDecision"
  | "importPipeline"
  | "musicbrainz"
  | "coverArt"
  | "publish"
>;

export type BooksDeps = Pick<
  ModuleContext,
  | "db"
  | "logger"
  | "settings"
  | "library"
  | "indexers"
  | "releases"
  | "downloads"
  | "downloadsService"
  | "seenReleases"
  | "grabDecision"
  | "importPipeline"
  | "bookSources"
  | "bookCovers"
  | "publish"
>;

export interface DownloadsDeps {
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly library: LibraryRepository;
  readonly downloads: DownloadRepository;
  readonly downloadsService: DownloadService;
  /**
   * Enabled module manifests so the queue empty state can offer the right
   * library. Optional for test fakes; omitted means every library.
   */
  readonly modules?: readonly ModuleManifest[];
  /**
   * What searching again after a removal needs. Optional for test fakes; without
   * it the queue does not offer to block a release.
   */
  readonly search?: Pick<ModuleContext, "db" | "indexers" | "grabDecision"> & {
    readonly seenReleases?: SeenReleases;
  };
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
  readonly publish?: PublishEvent;
  readonly grabDecision: GrabDecision;
}

export interface ModuleManifest {
  readonly id: string;
  readonly name: string;
  readonly requires?: readonly string[];
  /** Setup leaves it out until it is chosen. */
  readonly offByDefault?: boolean;
  /** Absent for modules without library items. A library has one owner. */
  readonly libraries?: readonly LibraryDefinition[];
  readonly routes: (context: ModuleContext) => AnyElysia;
  /** Fetches the details of one library item again; absent when they come with the item. */
  readonly refreshItem?: (context: ModuleContext, itemId: number) => Promise<void>;
  /** How a scan takes in files for one of its libraries; a library of videos needs none. */
  readonly scanner?: (context: ModuleContext, library: LibraryModule) => LibraryScanner;
  /** How members find titles to ask for, for one of its libraries. */
  readonly requests?: (context: ModuleContext, library: LibraryModule) => RequestSource;
  /** The app this module stands in for, whose library can be imported. */
  readonly oldApp?: OldApp;
  readonly nav: readonly NavEntry[];
  readonly jobs: readonly JobDefinition[];
  readonly events: readonly EventSubscription[];
  readonly settings: SettingsSchema;
}
