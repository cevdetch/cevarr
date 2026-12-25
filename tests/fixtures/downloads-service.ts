import type { Database } from "bun:sqlite";
import {
  createDownloadRepository,
  createDownloadService,
  createLibraryRepository,
  createReleasesRepository,
} from "../../src/core";
import type { DownloadService, Logger, SettingsService } from "../../src/core";

/** The real download service over a test database, for pages that only need one present. */
export function testDownloadsService(
  db: Database,
  settings: SettingsService,
  logger: Logger,
): DownloadService {
  return createDownloadService({
    db,
    settings,
    logger,
    downloads: createDownloadRepository(db),
    library: createLibraryRepository(db),
    releases: createReleasesRepository(db),
  });
}
