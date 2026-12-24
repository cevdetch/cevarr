import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import type { MetadataProvider } from "../metadata/types";
import type { LibraryRepository } from "./repository";
import { parseRelease } from "../releases/parser";
import { readdirSync, statSync } from "node:fs";
import { isLibraryModule, moduleForItemType, type LibraryModule } from "../libraries";

const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"];

const SCAN_CONFIDENCE_HIGH = 80;
const SCAN_CONFIDENCE_MEDIUM = 50;

interface ScanSessionRow {
  readonly id: number;
  readonly rootFolder: string;
  readonly module: string;
  readonly status: string;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

interface ScanResult {
  readonly id: number;
  readonly filePath: string;
  readonly relativePath: string;
  readonly size: number;
  readonly matchedTitle: string;
  readonly matchedYear: number | null;
  readonly matchedType: string;
  readonly matchedProviderId: string;
  readonly confidence: number;
  readonly status: string;
  readonly files: readonly {
    readonly filePath: string;
    readonly relativePath: string;
    readonly size: number;
    readonly seasonNumber: number | null;
    readonly episodeNumber: number | null;
    readonly parsedTitle: string;
  }[];
}

interface ScanService {
  readonly startScan: (options: {
    readonly rootFolderId: number;
    readonly module: LibraryModule;
  }) => number;
  readonly getSession: (sessionId: number) => ScanSessionRow | null;
  readonly listResults: (sessionId: number) => ScanResult[];
  readonly confirmResult: (options: {
    readonly resultId: number;
    readonly matchedProviderId: string;
    readonly matchedTitle: string;
    readonly matchedYear: number | null;
    readonly matchedType: "movie" | "series";
  }) => void;
  readonly skipResult: (resultId: number) => void;
  readonly executeScan: (sessionId: number) => Promise<void>;
}

function isVideoFile(name: string): boolean {
  const lower = name.toLowerCase();
  return VIDEO_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function readDirectoryRecursively(directory: string): string[] {
  const entries: string[] = [];
  let items: string[] = [];
  try {
    items = readdirSync(directory, { withFileTypes: true }).map((entry) => entry.name);
  } catch {
    return [];
  }

  for (const name of items) {
    const fullPath = directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
    try {
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        const nested = readDirectoryRecursively(fullPath);
        for (const nestedPath of nested) {
          entries.push(nestedPath);
        }
      } else if (stat.isFile()) {
        entries.push(fullPath);
      }
    } catch {
      // Skip entries that cannot be stat'ed.
    }
  }

  return entries;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size ?? 0;
  } catch {
    return 0;
  }
}

function fileName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

function directoryOf(filePath: string): string {
  return filePath.slice(0, filePath.lastIndexOf("/"));
}

function cleanSearchQuery(name: string): string {
  let query = name;
  const dot = query.lastIndexOf(".");
  if (dot !== -1) {
    query = query.slice(0, dot);
  }
  query = query
    .replaceAll(/\b(?:1080p|720p|2160p|4k|uhd|1080i|576p|480p)\b/giu, " ")
    .replaceAll(
      /\b(?:bluray|blu.?ray|bdremux|brrip|bdrip|web-?dl|web-?rip|webrip|hdtv|dvdrip|dvd)\b/giu,
      " ",
    )
    .replaceAll(/\b(?:av1|hevc|h.?265|x265|h.?264|x264|xvid|divx)\b/giu, " ")
    .replaceAll(/\b(?:dolby.?vision|hdr10\+?|hdr|sdr)\b/giu, " ")
    .replaceAll(
      /\b(?:multi|english|japanese|chinese|korean|german|french|spanish|russian|italian|portuguese|subs|dub)\b/giu,
      " ",
    )
    .replaceAll(/\b(?:proper|repack)\b/giu, " ")
    .replaceAll(/[._]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return query;
}

function seriesKey(path: string): string {
  return path.toLowerCase();
}

function computeMovieConfidence(
  parsed: ReturnType<typeof parseRelease>,
  candidate: { readonly year: number | null },
): number {
  let score = SCAN_CONFIDENCE_MEDIUM;
  if (candidate.year !== null && parsed.year !== null && candidate.year === parsed.year) {
    score += 20;
  }
  if (score > SCAN_CONFIDENCE_HIGH) {
    score = SCAN_CONFIDENCE_HIGH;
  }
  return score;
}

export function createScanService(options: {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly metadata: MetadataProvider;
  readonly logger: Logger;
}): ScanService {
  const { db, library, metadata, logger } = options;

  function findRootFolderId(path: string, module: string): number | null {
    const row = db
      .prepare<{ id: number }, [string, string]>(
        "SELECT id FROM root_folders WHERE path = ? AND module = ? LIMIT 1",
      )
      .get(path, module);
    if (row === null || row === undefined) {
      return null;
    }
    return row.id;
  }

  function findMediaFileByPath(
    path: string,
  ): { readonly id: number; readonly byHand: number } | null {
    const row = db
      .prepare<{ id: number; byHand: number }, [string]>(
        "SELECT id, episodes_by_hand AS byHand FROM media_files WHERE path = ? LIMIT 1",
      )
      .get(path);
    if (row === null || row === undefined) {
      return null;
    }
    return row;
  }

  function createMediaFile(input: {
    readonly itemId: number;
    readonly path: string;
    readonly relativePath: string;
    readonly size: number;
  }): number {
    const now = new Date().toISOString();
    const result = db
      .prepare(
        `INSERT INTO media_files (item_id, path, relative_path, size, quality, codec, hdr, language,
                  release_group, source_download_id, imported_at)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
      )
      .run(input.itemId, input.path, input.relativePath, input.size, now);
    return Number(result.lastInsertRowid);
  }

  function listResultFiles(resultId: number): readonly {
    readonly filePath: string;
    readonly relativePath: string;
    readonly size: number;
    readonly seasonNumber: number | null;
    readonly episodeNumber: number | null;
    readonly parsedTitle: string;
  }[] {
    const rows = db
      .prepare<
        {
          readonly file_path: string;
          readonly relative_path: string;
          readonly size: number;
          readonly season_number: number | null;
          readonly episode_number: number | null;
          readonly parsed_title: string;
        },
        [number]
      >(
        `SELECT file_path, relative_path, size, season_number,
                episode_number, parsed_title
         FROM scan_result_files WHERE result_id = ? ORDER BY file_path`,
      )
      .all(resultId);
    return rows.map((row) => ({
      filePath: row.file_path,
      relativePath: row.relative_path,
      size: row.size,
      seasonNumber: row.season_number,
      episodeNumber: row.episode_number,
      parsedTitle: row.parsed_title,
    }));
  }

  /** Episode ids of a series by "season:episode". */
  function knownEpisodes(seriesId: number): ReadonlyMap<string, number> {
    const seasonNumbers = new Map(
      library.findSeasonsBySeries(seriesId).map((season) => [season.id, season.seasonNumber]),
    );
    return new Map(
      library
        .findEpisodesBySeries(seriesId)
        .map((episode) => [
          `${String(seasonNumbers.get(episode.seasonId))}:${String(episode.episodeNumber)}`,
          episode.id,
        ]),
    );
  }

  function upsertScanItem(
    module: LibraryModule,
    type: "movie" | "series",
    input: {
      readonly providerId: string;
      readonly title: string;
      readonly year: number | null;
      readonly rootFolderId: number | null;
    },
  ): number {
    const existing = library.findItemByProvider("tmdb", input.providerId);
    if (existing !== null) {
      // Known item: keep its metadata and monitoring, only record the files.
      if (existing.rootFolderId === null && input.rootFolderId !== null) {
        library.updateItemRootFolder(existing.id, input.rootFolderId);
      }
      library.touchItem(existing.id);
      return existing.id;
    }
    const created = library.upsertItem({
      module,
      type,
      title: input.title,
      sortTitle: input.title,
      year: input.year,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: input.providerId,
      monitor: true,
      rootFolderId: input.rootFolderId,
      folderPath: "",
    });
    return created.id;
  }

  function startScan(scanOptions: {
    readonly rootFolderId: number;
    readonly module: LibraryModule;
  }): number {
    const rootFolder = library
      .findRootFolders(scanOptions.module)
      .find((folder) => folder.id === scanOptions.rootFolderId);
    if (rootFolder === undefined) {
      throw new Error(
        `Root folder ${scanOptions.rootFolderId} not found for module ${scanOptions.module}`,
      );
    }

    const now = new Date().toISOString();
    const result = db
      .prepare(
        `INSERT INTO scan_sessions (root_folder, module, status, created_at)
         VALUES (?, ?, 'in_progress', ?)`,
      )
      .run(rootFolder.path, scanOptions.module, now);
    return Number(result.lastInsertRowid);
  }

  function getSession(sessionId: number): ScanSessionRow | null {
    const row = db
      .prepare<ScanSessionRow, [number]>(
        `SELECT id, root_folder AS rootFolder, module, status, created_at AS createdAt,
                completed_at AS completedAt
         FROM scan_sessions WHERE id = ?`,
      )
      .get(sessionId);
    if (row === null || row === undefined) {
      return null;
    }
    return row;
  }

  function listResults(sessionId: number): ScanResult[] {
    const results = db
      .prepare<
        {
          readonly id: number;
          readonly sessionId: number;
          readonly filePath: string;
          readonly relativePath: string;
          readonly size: number;
          readonly itemId: number | null;
          readonly matchedTitle: string;
          readonly matchedYear: number | null;
          readonly matchedType: string;
          readonly matchedProviderId: string;
          readonly confidence: number;
          readonly status: string;
          readonly createdAt: string;
        },
        [number]
      >(
        `SELECT id, session_id AS sessionId, file_path AS filePath, relative_path AS relativePath,
                size, item_id AS itemId, matched_title AS matchedTitle, matched_year AS matchedYear,
                matched_type AS matchedType, matched_provider_id AS matchedProviderId,
                confidence, status, created_at AS createdAt
         FROM scan_results WHERE session_id = ? ORDER BY file_path`,
      )
      .all(sessionId);

    return results.map((row) => ({
      id: row.id,
      filePath: row.filePath,
      relativePath: row.relativePath,
      size: row.size,
      matchedTitle: row.matchedTitle,
      matchedYear: row.matchedYear,
      matchedType: row.matchedType,
      matchedProviderId: row.matchedProviderId,
      confidence: row.confidence,
      status: row.status,
      files: listResultFiles(row.id),
    }));
  }

  function confirmResult(confirmOptions: {
    readonly resultId: number;
    readonly matchedProviderId: string;
    readonly matchedTitle: string;
    readonly matchedYear: number | null;
    readonly matchedType: "movie" | "series";
  }): void {
    const result = db
      .prepare<{ id: number; session_id: number }, [number]>(
        `SELECT id, session_id FROM scan_results WHERE id = ?`,
      )
      .get(confirmOptions.resultId);
    if (result === null || result === undefined) {
      throw new Error(`Scan result ${confirmOptions.resultId} not found`);
    }

    const session = getSession(result.session_id);
    if (session === null) {
      throw new Error(`Scan session ${result.session_id} not found`);
    }

    const rootFolderId =
      session.module === moduleForItemType(confirmOptions.matchedType)
        ? findRootFolderId(session.rootFolder, session.module)
        : null;

    const itemId = upsertScanItem(
      moduleForItemType(confirmOptions.matchedType),
      confirmOptions.matchedType,
      {
        providerId: confirmOptions.matchedProviderId,
        title: confirmOptions.matchedTitle,
        year: confirmOptions.matchedYear,
        rootFolderId,
      },
    );

    if (confirmOptions.matchedType === "movie") {
      // Movies get one media file per matched file.
    } else {
      const bySeason = new Map<
        number,
        {
          readonly title: string;
          readonly overview: string;
          readonly posterPath: string;
          readonly episodes: readonly {
            readonly episodeNumber: number;
            readonly absoluteNumber: number | null;
            readonly title: string;
            readonly airDate: string | null;
            readonly overview: string;
            readonly stillPath: string;
            readonly monitored: boolean;
          }[];
        }
      >();
      for (const file of listResultFiles(confirmOptions.resultId)) {
        // A name without an episode number says nothing about which episode it is,
        // and the name of a file set by hand is not read.
        if (file.episodeNumber === null || findMediaFileByPath(file.filePath)?.byHand === 1) {
          continue;
        }
        const seasonNumber = file.seasonNumber ?? 1;
        let season = bySeason.get(seasonNumber);
        if (season === undefined) {
          season = {
            title: `Season ${seasonNumber}`,
            overview: "",
            posterPath: "",
            episodes: [],
          };
          bySeason.set(seasonNumber, season);
        }
        const episodes = [
          ...season.episodes,
          {
            episodeNumber: file.episodeNumber,
            absoluteNumber: null,
            title: file.parsedTitle,
            airDate: null,
            overview: "",
            stillPath: "",
            monitored: true,
          },
        ];
        bySeason.set(seasonNumber, { ...season, episodes });
      }

      // Add only what the library does not know yet: file names must not
      // overwrite the metadata of existing seasons and episodes.
      const known = knownEpisodes(itemId);
      const existingSeasons = new Map(
        library.findSeasonsBySeries(itemId).map((season) => [season.seasonNumber, season]),
      );
      const seasons = [...bySeason.entries()].map(([seasonNumber, scanned]) => {
        const season = {
          ...scanned,
          ...existingSeasons.get(seasonNumber),
          episodes: scanned.episodes.filter(
            (episode) => !known.has(`${String(seasonNumber)}:${String(episode.episodeNumber)}`),
          ),
        };
        return {
          seasonNumber,
          title: season.title,
          overview: season.overview,
          posterPath: season.posterPath,
          monitored: true,
          episodes: season.episodes,
        };
      });

      library.upsertSeries(itemId, {
        itemId,
        network: "",
        firstAirDate:
          confirmOptions.matchedYear === null ? null : `${confirmOptions.matchedYear}-01-01`,
        status: "",
        tvdbId: null,
        seasons,
      });
    }

    const episodeIds = knownEpisodes(itemId);
    for (const file of listResultFiles(confirmOptions.resultId)) {
      const known = findMediaFileByPath(file.filePath);
      const mediaFileId =
        known?.id ??
        createMediaFile({
          itemId,
          path: file.filePath,
          relativePath: file.relativePath,
          size: file.size,
        });
      const episodeId = episodeIds.get(
        `${String(file.seasonNumber ?? 1)}:${String(file.episodeNumber)}`,
      );
      // A file that has links, or was set by hand, keeps exactly those.
      const linked =
        known?.byHand === 1 ||
        db.prepare("SELECT 1 FROM episode_files WHERE media_file_id = ?").get(mediaFileId) !== null;
      if (confirmOptions.matchedType === "series" && episodeId !== undefined && !linked) {
        db.prepare(
          "INSERT OR IGNORE INTO episode_files (media_file_id, episode_id) VALUES (?, ?)",
        ).run(mediaFileId, episodeId);
      }
    }

    db.prepare("UPDATE scan_results SET status = 'confirmed' WHERE id = ?").run(
      confirmOptions.resultId,
    );
  }

  function skipResult(resultId: number): void {
    const existing = db
      .prepare<{ id: number }, [number]>("SELECT id FROM scan_results WHERE id = ?")
      .get(resultId);
    if (existing === null || existing === undefined) {
      throw new Error(`Scan result ${resultId} not found`);
    }
    db.prepare("UPDATE scan_results SET status = 'skipped' WHERE id = ?").run(resultId);
  }

  async function processMovieFile(input: {
    readonly sessionId: number;
    readonly filePath: string;
    readonly rootFolder: string;
    readonly now: string;
  }): Promise<void> {
    const { sessionId, filePath, rootFolder, now } = input;
    const name = fileName(filePath);
    const relative = filePath.slice(
      rootFolder.endsWith("/") ? rootFolder.length : rootFolder.length + 1,
    );
    const size = fileSize(filePath);
    const parsed = parseRelease(name);

    const query = cleanSearchQuery(name);
    let matchedTitle = "";
    let matchedYear: number | null = null;
    let matchedProviderId = "";
    let confidence = SCAN_CONFIDENCE_MEDIUM;

    if (query !== "") {
      try {
        const search = await metadata.searchMovies(query, parsed.year ?? undefined);
        const [best] = search;
        if (best !== undefined) {
          matchedTitle = best.title;
          matchedYear = best.year;
          matchedProviderId = best.id;
          confidence = computeMovieConfidence(parsed, best);
        }
      } catch (error) {
        logger.warn("TMDB search failed during scan", {
          file: filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const resultRow = db
      .prepare<
        { id: number },
        [number, string, string, number, string, number | null, string, number, string]
      >(
        `INSERT INTO scan_results (session_id, file_path, relative_path, size, item_id, matched_title,
                  matched_year, matched_type, matched_provider_id, confidence, status, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 'movie', ?, ?, 'pending', ?)
         RETURNING id`,
      )
      .get(
        sessionId,
        filePath,
        relative,
        size,
        matchedTitle,
        matchedYear ?? null,
        matchedProviderId,
        confidence,
        now,
      );
    if (resultRow !== null && resultRow !== undefined && resultRow.id !== undefined) {
      db.prepare(
        `INSERT INTO scan_result_files (result_id, file_path, relative_path, size, season_number,
                  episode_number, parsed_title)
         VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(resultRow.id, filePath, relative, size, name);
    }
  }

  async function processTvSeries(input: {
    readonly sessionId: number;
    readonly seriesFiles: string[];
    readonly rootFolder: string;
    readonly now: string;
  }): Promise<void> {
    const { sessionId, seriesFiles, rootFolder, now } = input;
    if (seriesFiles.length === 0) {
      return;
    }

    const [firstFile] = seriesFiles;
    if (firstFile === undefined) {
      return;
    }
    const relative = firstFile.slice(
      rootFolder.endsWith("/") ? rootFolder.length : rootFolder.length + 1,
    );
    const parts = relative.split("/");
    const seriesFolder = parts.length > 1 ? (parts[0] ?? "") : fileName(directoryOf(firstFile));
    const query = cleanSearchQuery(seriesFolder);

    let matchedTitle = seriesFolder;
    let matchedYear: number | null = null;
    let matchedProviderId = "";
    let confidence = 0;

    if (query !== "") {
      try {
        const search = await metadata.searchSeries(query);
        const [best] = search;
        if (best !== undefined) {
          matchedTitle = best.name;
          matchedYear =
            best.firstAirDate === null ? null : new Date(best.firstAirDate).getUTCFullYear();
          matchedProviderId = best.id;
          confidence = SCAN_CONFIDENCE_HIGH;
        }
      } catch (error) {
        logger.warn("TMDB series search failed during scan", {
          series: seriesFolder,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    for (const file of seriesFiles) {
      const name = fileName(file);
      const fileRelative = file.slice(
        rootFolder.endsWith("/") ? rootFolder.length : rootFolder.length + 1,
      );
      const size = fileSize(file);
      const parsed = parseRelease(name);

      const resultRow = db
        .prepare<
          { id: number },
          [number, string, string, number, string, number | null, string, number, string]
        >(
          `INSERT INTO scan_results (session_id, file_path, relative_path, size, item_id, matched_title,
                    matched_year, matched_type, matched_provider_id, confidence, status, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, 'series', ?, ?, 'pending', ?)
           RETURNING id`,
        )
        .run(
          sessionId,
          file,
          fileRelative,
          size,
          matchedTitle,
          matchedYear ?? null,
          matchedProviderId,
          confidence,
          now,
        );
      // S00E00 names no episode, as in the wanted rule.
      const noEpisode = parsed.season === 0 && parsed.episode === 0;
      const resultRowId = resultRow.lastInsertRowid;
      if (resultRowId !== null && resultRowId !== undefined) {
        db.prepare(
          `INSERT INTO scan_result_files (result_id, file_path, relative_path, size, season_number,
                    episode_number, parsed_title)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          typeof resultRowId === "bigint" ? Number(resultRowId) : resultRowId,
          file,
          fileRelative,
          size,
          noEpisode ? null : (parsed.season ?? null),
          noEpisode ? null : (parsed.episode ?? null),
          name,
        );
      }
    }
  }

  async function executeScan(sessionId: number): Promise<void> {
    const session = getSession(sessionId);
    if (session === null) {
      throw new Error(`Scan session ${sessionId} not found`);
    }
    if (session.status !== "in_progress") {
      throw new Error(`Scan session ${sessionId} is not in progress`);
    }

    const { rootFolder } = session;
    if (!isLibraryModule(session.module)) {
      throw new Error(`Unknown scan module ${session.module}`);
    }
    const { module } = session;

    const files = readDirectoryRecursively(rootFolder);
    const videoFiles = files.filter((file) => isVideoFile(file));

    const now = new Date().toISOString();

    if (module === "movies") {
      await Promise.all(
        videoFiles.map(async (file) => {
          await processMovieFile({ sessionId, filePath: file, rootFolder, now });
        }),
      );
    } else {
      const seriesGroups = new Map<string, string[]>();
      for (const file of videoFiles) {
        const relative = file.slice(
          rootFolder.endsWith("/") ? rootFolder.length : rootFolder.length + 1,
        );
        const parts = relative.split("/");
        const seriesFolder = parts.length > 1 ? (parts[0] ?? "") : "";
        const groupKey = seriesKey(seriesFolder);
        const existing = seriesGroups.get(groupKey);
        if (existing === undefined) {
          seriesGroups.set(groupKey, [file]);
        } else {
          existing.push(file);
        }
      }

      await Promise.all(
        [...seriesGroups.values()].map(async (seriesFiles) => {
          await processTvSeries({ sessionId, seriesFiles, rootFolder, now });
        }),
      );
    }

    db.prepare("UPDATE scan_sessions SET status = 'completed', completed_at = ? WHERE id = ?").run(
      now,
      sessionId,
    );
  }

  return {
    startScan,
    getSession,
    listResults,
    confirmResult,
    skipResult,
    executeScan,
  };
}

export { SCAN_CONFIDENCE_HIGH, SCAN_CONFIDENCE_MEDIUM };
export type { ScanService, ScanSessionRow, ScanResult };
