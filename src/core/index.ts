export { createApp, withAuth } from "./app";
export type { AppDependencies, AuthAppDependencies, HealthResponse } from "./app";
export { configFileExists, ensureDataDir, loadConfig, writeModules } from "./config";
export type { AppConfig, LoadConfigOptions } from "./config";
export { openDatabase } from "./db";
export { createLogger } from "./logging";
export type { Logger, LogFields, CreateLoggerOptions } from "./logging";
export { loadMigrations, migrationKey, runMigrations } from "./migrations";
export type { Migration, RunMigrationsOptions } from "./migrations";
export { APP_SETTINGS, createSettingsService } from "./settings";
export type { SettingDefinition, SettingsService } from "./settings";
export { createModuleRegistry, ModuleRegistryError } from "./module-registry";
export type { ModuleRegistry, ModuleRegistryOptions } from "./module-registry";
export type {
  AppEventName,
  EventSubscription,
  JobDefinition,
  ModuleContext,
  ModuleManifest,
  ModuleService,
  NavEntry,
  SettingsSchema,
} from "./modules";
export type { MetadataProvider } from "./metadata/types";
export { createTmdbClient } from "./metadata/tmdb";
export { createTvdbClient } from "./metadata/tvdb";
export type { TvdbClient, TvdbEpisode } from "./metadata/tvdb";
export { matchTvdbEpisodes, translateEpisode } from "./metadata/mapping";
export {
  normalizeTitle,
  parseSeasonEpisode,
  matchMovie,
  matchTvRelease,
  matchRelease,
  sameEpisode,
  resolveEpisode,
} from "./releases/matcher";
export type { Release } from "./indexers/types";
export type {
  ItemRow,
  MovieRow,
  SeriesRow,
  SeasonRow,
  EpisodeRow,
  RootFolderRow,
} from "./library/repository";
export { createLibraryRepository } from "./library/repository";
export type { LibraryRepository } from "./library/repository";
export { createScanService } from "./library/scan";
export type { ScanService } from "./library/scan";
export type { IndexerRow, CreateIndexerInput, IndexerAdapter } from "./indexers/types";
export type { IndexerRegistry } from "./indexers/registry";
export { createIndexerRegistry } from "./indexers/registry";
export type {
  Quality,
  ParsedRelease,
  QualityProfile,
  CreateQualityProfileInput,
  UpdateQualityProfileInput,
  RankedRelease,
  RankingOptions,
  CustomFormat,
  CustomFormatCondition,
  CustomFormatField,
  CustomFormatOperator,
  CreateCustomFormatInput,
  QualityProfileFormatScore,
} from "./releases/types";
export {
  CUSTOM_FORMAT_FIELDS,
  CUSTOM_FORMAT_OPERATORS,
  conditionMatches,
  formatMatches,
  scoreCustomFormats,
  isCustomFormatCondition,
  parseCustomFormatConditions,
} from "./releases/formats";
export type { ReleasesRepository } from "./releases/repository";
export { createReleasesRepository } from "./releases/repository";
export { createDownloadService } from "./downloads/service";
export type { DownloadService } from "./downloads/service";
export type { DownloadRepository } from "./downloads/types";
export type { DownloadClient, DownloadRegistry, TorrentInfo } from "./downloads/types";
export { createDownloadRepository } from "./downloads/repository";
export { createDownloadRegistry } from "./downloads/registry";
export type { QbittorrentAdapterOptions } from "./downloads/qbittorrent";
export { createQbittorrentAdapter } from "./downloads/qbittorrent";
export type {
  ImportMode,
  ImportResult,
  ImportFileCandidate,
  ImportedFile,
  MediaFileRow,
} from "./import/types";
export { createImportPipeline } from "./import/service";
export type { ImportPipeline, ImportSettings } from "./import/service";
export type { ImportFs } from "./import/executor";
export { createMediaFilesRepository } from "./import/repository";
export type { MediaFilesRepository } from "./import/repository";
export { parseRelease, qualityOf, qualityKey, parseQuality } from "./releases/parser";
export { createSeenReleases } from "./seen-releases";
export type { SeenReleases } from "./seen-releases";
export { createScheduler } from "./scheduler";
export type { JobRegistry, JobRun } from "./scheduler";
export { createEventBus } from "./events";
export {
  resolutionRank,
  sourceRank,
  qualityRank,
  compareQuality,
  findQuality,
  meetsCutoff,
  qualityDelayFor,
  effectiveDelayMinutes,
  codecPreferenceRank,
  hdrPreferenceRank,
  languageMatches,
  defaultTvProfile,
  defaultMovieProfile,
} from "./releases/quality";
export { rankRelease, rankReleases } from "./releases/ranking";
export {
  registerSnapshot,
  takeSnapshot,
  purgeSnapshot,
  snapshotCount,
  listSnapshots,
  UNDO_TTL_MINUTES,
  UNDO_TTL_MS,
  type UndoSnapshot,
  type UndoBlocklistPayload,
  type UndoDownloadPayload,
} from "./undo";
