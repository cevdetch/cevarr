import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createGrabDecision,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
} from "../../src/core";
import type { GrabDecision, IndexerRegistry } from "../../src/core";
import { discardLogLine } from "./logs";

/** A grab decision over the repositories of a test database. */
export function testGrabDecision(db: Database, indexers?: IndexerRegistry): GrabDecision {
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  return createGrabDecision({
    db,
    library: createLibraryRepository(db),
    releases: createReleasesRepository(db),
    downloads: createDownloadRepository(db),
    indexers: indexers ?? createIndexerRegistry(db, logger, settings),
    seenReleases: createSeenReleases(db),
    settings,
    logger,
  });
}
