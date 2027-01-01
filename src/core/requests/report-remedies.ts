import type { Database } from "bun:sqlite";
import { holdsSeries, itemPath, libraryFor } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import { fileEpisodes, loadSeries } from "../releases/wanted";
import type { Series } from "../releases/wanted";
import type { AdminProblemReport } from "./reports";

/** Maximum individual subtitle-search forms rendered inline inside one report's picker. */
export const MAX_INLINE_SUBTITLE_FILES = 25;

export interface SubtitleRemedyFile {
  readonly id: number;
  readonly label: string;
}

export interface ReportRemedy {
  readonly titleHref: string | null;
  readonly titleLinkLabel: "Open title" | "Open season" | "Open episode";
  readonly replaceHref: string | null;
  readonly subtitleFiles: readonly SubtitleRemedyFile[];
  readonly totalSubtitleFiles: number;
}

interface SeasonLookupRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonNumber: number;
}

interface EpisodeLookupRow {
  readonly id: number;
  readonly seriesId: number;
  readonly seasonId: number;
  readonly episodeNumber: number;
}

interface MediaFileLookupRow {
  readonly id: number;
  readonly itemId: number;
  readonly relativePath: string;
  readonly episodesByHand: number;
  readonly versionName: string | null;
}

interface BatchLookups {
  readonly db: Database;
  readonly subtitlesActive: boolean;
  readonly seasonsBySeries: ReadonlyMap<number, readonly SeasonLookupRow[]>;
  readonly episodesBySeries: ReadonlyMap<number, readonly EpisodeLookupRow[]>;
  readonly filesByItem: ReadonlyMap<number, readonly MediaFileLookupRow[]>;
  readonly episodesByFile: ReadonlyMap<number, readonly number[]>;
  readonly seriesCache: Map<number, Series>;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function formatEpisodeTag(
  episodeIds: readonly number[],
  episodes: readonly EpisodeLookupRow[],
  seasons: readonly SeasonLookupRow[],
): string {
  const episodeMap = new Map(episodes.map((ep) => [ep.id, ep]));
  const seasonMap = new Map(seasons.map((season) => [season.id, season.seasonNumber]));
  const ordered = episodeIds
    .flatMap((id) => {
      const ep = episodeMap.get(id);
      const season = ep === undefined ? undefined : seasonMap.get(ep.seasonId);
      return ep === undefined || season === undefined ? [] : [{ season, number: ep.episodeNumber }];
    })
    .toSorted((left, right) => left.season - right.season || left.number - right.number);
  const [first] = ordered;
  if (first === undefined) {
    return "";
  }
  const code = (entry: { readonly season: number; readonly number: number }): string =>
    `S${twoDigits(entry.season)}E${twoDigits(entry.number)}`;
  if (ordered.length === 1) {
    return code(first);
  }
  const last = ordered.at(-1) ?? first;
  const consecutive =
    ordered.every(({ season }) => season === first.season) &&
    ordered.every((entry, index) => entry.number === first.number + index);
  return consecutive ? `${code(first)}–E${twoDigits(last.number)}` : ordered.map((entry) => code(entry)).join(", ");
}

function loadLookups(db: Database, subtitlesActive: boolean, itemIds: readonly number[]): BatchLookups {
  const idsJson = JSON.stringify(itemIds);
  const seasons = db
    .query<SeasonLookupRow, [string]>(
      `SELECT id, series_id AS seriesId, season_number AS seasonNumber
       FROM seasons WHERE series_id IN (SELECT value FROM json_each(?))
       ORDER BY season_number ASC`,
    )
    .all(idsJson);
  const episodes = db
    .query<EpisodeLookupRow, [string]>(
      `SELECT id, series_id AS seriesId, season_id AS seasonId, episode_number AS episodeNumber
       FROM episodes WHERE series_id IN (SELECT value FROM json_each(?))
       ORDER BY episode_number ASC`,
    )
    .all(idsJson);
  const files = db
    .query<MediaFileLookupRow, [string]>(
      `SELECT mf.id, mf.item_id AS itemId, mf.relative_path AS relativePath,
         mf.episodes_by_hand AS episodesByHand, v.name AS versionName
       FROM media_files mf
       LEFT JOIN item_versions v ON v.id = mf.version_id
       WHERE mf.item_id IN (SELECT value FROM json_each(?))
       ORDER BY mf.relative_path ASC, mf.id ASC`,
    )
    .all(idsJson);
  const links = db
    .query<{ mediaFileId: number; episodeId: number }, [string]>(
      `SELECT ef.media_file_id AS mediaFileId, ef.episode_id AS episodeId
       FROM episode_files ef
       JOIN media_files mf ON mf.id = ef.media_file_id
       WHERE mf.item_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idsJson);

  const episodesByFile = new Map<number, number[]>();
  for (const link of links) {
    const existing = episodesByFile.get(link.mediaFileId);
    if (existing === undefined) {
      episodesByFile.set(link.mediaFileId, [link.episodeId]);
    } else {
      existing.push(link.episodeId);
    }
  }
  return {
    db,
    subtitlesActive,
    seasonsBySeries: Map.groupBy(seasons, ({ seriesId }) => seriesId),
    episodesBySeries: Map.groupBy(episodes, ({ seriesId }) => seriesId),
    filesByItem: Map.groupBy(files, ({ itemId }) => itemId),
    episodesByFile,
    seriesCache: new Map(),
  };
}

function cachedSeries(lookups: BatchLookups, itemId: number): Series {
  const existing = lookups.seriesCache.get(itemId);
  if (existing !== undefined) {
    return existing;
  }
  const loaded = loadSeries(createLibraryRepository(lookups.db), itemId);
  lookups.seriesCache.set(itemId, loaded);
  return loaded;
}

function coveredEpisodeIdsForFile(lookups: BatchLookups, file: MediaFileLookupRow): readonly number[] {
  const linked = lookups.episodesByFile.get(file.id) ?? [];
  if (file.episodesByHand !== 0) {
    return linked;
  }
  return fileEpisodes(
    { relativePath: file.relativePath, episodeIds: linked, episodesByHand: false },
    cachedSeries(lookups, file.itemId),
  );
}

function subtitleLabel(
  file: MediaFileLookupRow,
  linkedEpisodes: readonly number[],
  seriesMeta: { readonly episodes: readonly EpisodeLookupRow[]; readonly seasons: readonly SeasonLookupRow[] } | null,
): string {
  const epTag = seriesMeta === null ? "" : formatEpisodeTag(linkedEpisodes, seriesMeta.episodes, seriesMeta.seasons);
  const prefix = [file.versionName, epTag].filter((part): part is string => part !== null && part !== "").join(" · ");
  return prefix === "" ? file.relativePath : `${prefix} — ${file.relativePath}`;
}

interface ResolvedScope {
  readonly titleHref: string;
  readonly titleLinkLabel: ReportRemedy["titleLinkLabel"];
  readonly replaceQuery: string | null;
  readonly targetEpisodeIds: ReadonlySet<number> | null;
}

function resolveSeriesScope(report: AdminProblemReport, base: string, lookups: BatchLookups): ResolvedScope {
  const { itemId, seasonNumber, episodeNumber } = report;
  if (itemId === null || seasonNumber === null) {
    return { titleHref: base, titleLinkLabel: "Open title", replaceQuery: "after=replace", targetEpisodeIds: null };
  }
  const seasons = lookups.seasonsBySeries.get(itemId) ?? [];
  const season = seasons.find((entry) => entry.seasonNumber === seasonNumber);
  if (season === undefined) {
    // Never widen a missing season to the whole series.
    return { titleHref: base, titleLinkLabel: "Open title", replaceQuery: null, targetEpisodeIds: new Set() };
  }
  const episodes = lookups.episodesBySeries.get(itemId) ?? [];
  if (episodeNumber !== null) {
    const episode = episodes.find((entry) => entry.seasonId === season.id && entry.episodeNumber === episodeNumber);
    if (episode === undefined) {
      return {
        titleHref: `${base}?season=${String(season.id)}#season-${String(season.id)}`,
        titleLinkLabel: "Open season",
        replaceQuery: null,
        targetEpisodeIds: new Set(),
      };
    }
    return {
      titleHref: `${base}?season=${String(season.id)}#episode-${String(episode.id)}`,
      titleLinkLabel: "Open episode",
      replaceQuery: `episode=${String(episode.id)}&after=replace`,
      targetEpisodeIds: new Set([episode.id]),
    };
  }
  const seasonEpisodeIds = new Set(episodes.filter((ep) => ep.seasonId === season.id).map(({ id }) => id));
  return {
    titleHref: `${base}?season=${String(season.id)}#season-${String(season.id)}`,
    titleLinkLabel: "Open season",
    replaceQuery: `season=${String(season.id)}&after=replace`,
    targetEpisodeIds: seasonEpisodeIds,
  };
}

function hasFilesInScope(files: readonly MediaFileLookupRow[], scope: ResolvedScope, lookups: BatchLookups): boolean {
  if (scope.replaceQuery === null) {
    return false;
  }
  if (scope.targetEpisodeIds === null) {
    return files.length > 0;
  }
  if (scope.targetEpisodeIds.size === 0) {
    return false;
  }
  const targetEpisodes = scope.targetEpisodeIds;
  return files.some((file) => coveredEpisodeIdsForFile(lookups, file).some((epId) => targetEpisodes.has(epId)));
}

function collectSubtitleFiles(
  report: AdminProblemReport,
  files: readonly MediaFileLookupRow[],
  options: { readonly scope: ResolvedScope; readonly bySeries: boolean; readonly lookups: BatchLookups },
): readonly SubtitleRemedyFile[] {
  const { scope, bySeries, lookups } = options;
  if (
    !lookups.subtitlesActive ||
    libraryFor(report.library).media !== "video" ||
    report.itemId === null ||
    (scope.targetEpisodeIds !== null && scope.targetEpisodeIds.size === 0)
  ) {
    return [];
  }
  const seriesMeta = bySeries
    ? {
        episodes: lookups.episodesBySeries.get(report.itemId) ?? [],
        seasons: lookups.seasonsBySeries.get(report.itemId) ?? [],
      }
    : null;
  const targetEpisodes = scope.targetEpisodeIds;
  const collected: SubtitleRemedyFile[] = [];
  for (const file of files) {
    const linked = lookups.episodesByFile.get(file.id) ?? [];
    // The subtitles service refuses series files with no episode_files links.
    if (bySeries && linked.length === 0) {
      continue;
    }
    if (targetEpisodes !== null && !linked.some((epId) => targetEpisodes.has(epId))) {
      continue;
    }
    collected.push({ id: file.id, label: subtitleLabel(file, linked, seriesMeta) });
  }
  return collected.toSorted((left, right) => left.label.localeCompare(right.label));
}

function buildRemedy(report: AdminProblemReport, lookups: BatchLookups): ReportRemedy {
  if (report.itemId === null) {
    return {
      titleHref: null,
      titleLinkLabel: "Open title",
      replaceHref: null,
      subtitleFiles: [],
      totalSubtitleFiles: 0,
    };
  }
  const base = itemPath(report.library, report.itemId);
  const bySeries = holdsSeries(report.library);
  const scope: ResolvedScope = bySeries
    ? resolveSeriesScope(report, base, lookups)
    : { titleHref: base, titleLinkLabel: "Open title", replaceQuery: "after=replace", targetEpisodeIds: null };
  const files = lookups.filesByItem.get(report.itemId) ?? [];
  const hasReplace = hasFilesInScope(files, scope, lookups);
  const allSubtitleFiles = collectSubtitleFiles(report, files, { scope, bySeries, lookups });

  return {
    titleHref: scope.titleHref,
    titleLinkLabel: scope.titleLinkLabel,
    replaceHref: hasReplace && scope.replaceQuery !== null ? `${base}/files/delete?${scope.replaceQuery}` : null,
    subtitleFiles: allSubtitleFiles.slice(0, MAX_INLINE_SUBTITLE_FILES),
    totalSubtitleFiles: allSubtitleFiles.length,
  };
}

/**
 * Resolves the admin remedies (scoped title link, #168 replacement link, and subtitle search
 * targets) for a list of open problem reports using batched queries.
 */
export function resolveReportRemedies(
  deps: { readonly db: Database; readonly subtitlesActive: boolean },
  reports: readonly AdminProblemReport[],
): ReadonlyMap<number, ReportRemedy> {
  if (reports.length === 0) {
    return new Map();
  }
  const itemIds = [...new Set(reports.flatMap(({ itemId }) => itemId ?? []))];
  const lookups = loadLookups(deps.db, deps.subtitlesActive, itemIds);
  return new Map(reports.map((report) => [report.id, buildRemedy(report, lookups)]));
}
