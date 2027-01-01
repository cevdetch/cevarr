import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../core-settings";
import { holdsSeries, isLibraryModule } from "../libraries";
import type { LibraryModule } from "../libraries";
import { createVersionsRepository } from "../library/versions";
import { createWanted } from "../releases/wanted";
import { isConstraintError } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import type { SettingsService } from "../settings";
import type { MemberRequest, Requests } from "./requests";
import type { RequestSources } from "./types";

export const MAX_REPORT_NOTE_LENGTH = 500;
export const MAX_REPORT_ANSWER_LENGTH = 500;
const DELETED_TITLE_ANSWER = "The title was removed from the library.";

export type ProblemReason = "audio" | "subtitles" | "quality" | "wrong_title" | "other";

export const PROBLEM_REASONS: readonly { readonly value: ProblemReason; readonly label: string }[] = [
  { value: "audio", label: "Wrong audio language" },
  { value: "subtitles", label: "Subtitles missing or wrong" },
  { value: "quality", label: "Bad picture or sound" },
  { value: "wrong_title", label: "Wrong title" },
  { value: "other", label: "Something else" },
];

export function parseProblemReason(raw: string | null | undefined): ProblemReason | null {
  const value = (raw ?? "").trim().toLowerCase();
  return PROBLEM_REASONS.find((entry) => entry.value === value)?.value ?? null;
}

export function problemReasonLabel(reason: ProblemReason): string {
  return PROBLEM_REASONS.find((entry) => entry.value === reason)?.label ?? "Something else";
}

/** Formats a report's target scope as "Whole title", "Specials", "Season N", or "S01E02". */
export function formatReportScope(report: {
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
}): string {
  if (report.seasonNumber === null) {
    return "Whole title";
  }
  if (report.episodeNumber === null) {
    return report.seasonNumber === 0 ? "Specials" : `Season ${String(report.seasonNumber)}`;
  }
  const season = String(report.seasonNumber).padStart(2, "0");
  const episode = String(report.episodeNumber).padStart(2, "0");
  return `S${season}E${episode}`;
}

/** Collapses line breaks/tabs, strips control characters, and bounds free text without splitting surrogate pairs. */
export function sanitizeReportText(raw: string, maxLength: number): string {
  const cleaned = raw
    .replaceAll(/[\r\n\t]+/gu, " ")
    .replaceAll(/\p{Cc}/gu, "")
    .trim()
    .toWellFormed();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  const end = maxLength > 0 && (cleaned.codePointAt(maxLength - 1) ?? 0) > 65_535 ? maxLength - 1 : maxLength;
  return cleaned.slice(0, end);
}

export interface ReportableEpisode {
  readonly episodeNumber: number;
  readonly title: string;
}

export interface ReportableSeason {
  readonly seasonNumber: number;
  readonly episodes: readonly ReportableEpisode[];
}

export interface ReportableTarget {
  readonly request: MemberRequest;
  readonly itemId: number;
  readonly library: LibraryModule;
  readonly seasons: readonly ReportableSeason[];
}

export interface MemberProblemReport {
  readonly id: number;
  readonly library: LibraryModule;
  readonly itemId: number | null;
  readonly title: string;
  readonly year: number | null;
  readonly detail: string;
  readonly picture: string | null;
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
  readonly reason: ProblemReason;
  readonly note: string;
  readonly createdAt: string;
  readonly closedAt: string | null;
  readonly answer: string;
}

export interface AdminProblemReport extends MemberProblemReport {
  readonly userId: string;
  readonly member: string;
}

export type CreateReportResult =
  | { readonly ok: true; readonly report: AdminProblemReport }
  | { readonly ok: false; readonly code: "unavailable" | "invalid_reason" | "invalid_scope" | "duplicate" | "limit" };

export interface CreateReportInput {
  readonly userId: string;
  readonly requestId: number;
  readonly reason: ProblemReason;
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
  readonly note: string;
}

export interface ProblemReports {
  /** Which of this member's requests currently have files and can be reported. */
  readonly reportableRequestIds: (memberRequests: readonly MemberRequest[]) => ReadonlySet<number>;
  /** Loads one reportable request owned by this member, with seasons/episodes that have files; null otherwise. */
  readonly findReportable: (userId: string, requestId: number) => ReportableTarget | null;
  /** Opens a new problem report for a member's own ready title, enforcing uniqueness and per-member limits. */
  readonly create: (input: CreateReportInput) => CreateReportResult;
  /** All reports submitted by one member in active libraries (open first, then newest first). */
  readonly listOf: (userId: string) => readonly MemberProblemReport[];
  /** Open reports across all members in active libraries for the admin queue (oldest first). */
  readonly open: () => readonly AdminProblemReport[];
  /** Count of open reports in active libraries for the sidebar badge. */
  readonly openCount: () => number;
  /** Closes an open report with an optional answer; returns the closed report or null if already closed/missing. */
  readonly close: (id: number, answer: string) => AdminProblemReport | null;
}

interface ReportDbRow {
  readonly id: number;
  readonly user_id: string;
  readonly username: string;
  readonly item_id: number | null;
  readonly library: string;
  readonly title: string;
  readonly year: number | null;
  readonly detail: string;
  readonly picture: string | null;
  readonly season_number: number | null;
  readonly episode_number: number | null;
  readonly reason: string;
  readonly note: string;
  readonly created_at: string;
  readonly closed_at: string | null;
  readonly answer: string | null;
}

const REPORT_SELECT = `SELECT p.id, p.user_id, u.username, p.item_id, COALESCE(i.module, p.library) AS library,
    p.title, p.year, p.detail, p.picture, p.season_number, p.episode_number, p.reason, p.note,
    p.created_at, p.closed_at, p.answer
  FROM problem_reports p
  JOIN users u ON u.id = p.user_id
  LEFT JOIN items i ON i.id = p.item_id`;

function activeLibrariesJson(sources: RequestSources): string {
  return JSON.stringify([...sources.keys()]);
}

function mapRow(row: ReportDbRow, sources: RequestSources): AdminProblemReport | null {
  if (!isLibraryModule(row.library) || !sources.has(row.library)) {
    return null;
  }
  return {
    id: row.id,
    userId: row.user_id,
    member: row.username,
    itemId: row.item_id,
    library: row.library,
    title: row.title,
    year: row.year,
    detail: row.detail,
    picture: row.picture,
    seasonNumber: row.season_number,
    episodeNumber: row.episode_number,
    reason: parseProblemReason(row.reason) ?? "other",
    note: row.note,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    answer: row.answer ?? "",
  };
}

function itemModulesById(db: Readonly<Database>, itemIds: readonly number[]): ReadonlyMap<number, LibraryModule> {
  if (itemIds.length === 0) {
    return new Map();
  }
  const rows = db
    .query<{ readonly id: number; readonly module: string }, [string]>(
      "SELECT id, module FROM items WHERE id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(itemIds));
  const result = new Map<number, LibraryModule>();
  for (const row of rows) {
    if (isLibraryModule(row.module)) {
      result.set(row.id, row.module);
    }
  }
  return result;
}

/** Which series items have at least one non-aside file on disk (matches `holdsNothing` in `wanted.ts`). */
function seriesIdsWithFiles(db: Readonly<Database>, itemIds: readonly number[]): ReadonlySet<number> {
  if (itemIds.length === 0) {
    return new Set();
  }
  const rows = db
    .query<{ readonly item_id: number }, [string]>(
      `SELECT DISTINCT mf.item_id
       FROM media_files mf
       WHERE mf.item_id IN (SELECT value FROM json_each(?))
         AND (mf.episodes_by_hand = 0 OR EXISTS (SELECT 1 FROM episode_files ef WHERE ef.media_file_id = mf.id))`,
    )
    .all(JSON.stringify(itemIds));
  return new Set(rows.map(({ item_id: id }) => id));
}

function reportableSeasonsFor(db: Database, settings: SettingsService, itemId: number): readonly ReportableSeason[] {
  const wanted = createWanted({ db, settings });
  const versionIds: readonly (number | null)[] = [
    null,
    ...createVersionsRepository(db)
      .ofItems([itemId])
      .map(({ id }) => id),
  ];
  const episodeIds = new Set<number>();
  for (const versionId of versionIds) {
    for (const episodeId of wanted.seriesFiles(itemId, versionId).episodes.keys()) {
      episodeIds.add(episodeId);
    }
  }
  if (episodeIds.size === 0) {
    return [];
  }
  const rows = db
    .query<
      {
        readonly season_number: number;
        readonly episode_number: number;
        readonly episode_title: string;
      },
      [number, string]
    >(
      `SELECT s.season_number, e.episode_number, e.title AS episode_title
       FROM episodes e
       JOIN seasons s ON s.id = e.season_id
       WHERE e.series_id = ? AND e.id IN (SELECT value FROM json_each(?))
       ORDER BY s.season_number, e.episode_number`,
    )
    .all(itemId, JSON.stringify([...episodeIds]));
  const bySeason = new Map<number, ReportableEpisode[]>();
  for (const row of rows) {
    const episode: ReportableEpisode = { episodeNumber: row.episode_number, title: row.episode_title };
    const existing = bySeason.get(row.season_number);
    if (existing === undefined) {
      bySeason.set(row.season_number, [episode]);
    } else {
      existing.push(episode);
    }
  }
  return [...bySeason.entries()].map(([seasonNumber, episodes]) => ({ seasonNumber, episodes }));
}

function scopeMatches(options: {
  readonly library: LibraryModule;
  readonly seasons: readonly ReportableSeason[];
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
}): boolean {
  const { library, seasons, seasonNumber, episodeNumber } = options;
  if (!holdsSeries(library)) {
    return seasonNumber === null && episodeNumber === null;
  }
  if (seasonNumber === null) {
    return episodeNumber === null;
  }
  const season = seasons.find((entry) => entry.seasonNumber === seasonNumber);
  if (season === undefined) {
    return false;
  }
  return episodeNumber === null || season.episodes.some((ep) => ep.episodeNumber === episodeNumber);
}

/** Captures open report IDs for an item before `removeRows` nulls `item_id` via `ON DELETE SET NULL`. */
export function openReportIdsForItem(db: Readonly<Database>, itemId: number): readonly number[] {
  return db
    .query<{ readonly id: number }, [number]>("SELECT id FROM problem_reports WHERE item_id = ? AND closed_at IS NULL")
    .all(itemId)
    .map(({ id }) => id);
}

/** Closes reports whose library item was deleted (Rule 3 of #186). */
export function closeReportsForDeletedItem(db: Database, reportIds: readonly number[]): void {
  if (reportIds.length === 0) {
    return;
  }
  const now = new Date().toISOString();
  const stmt = db.prepare("UPDATE problem_reports SET closed_at = ?, answer = ? WHERE id = ? AND closed_at IS NULL");
  for (const id of reportIds) {
    stmt.run(now, DELETED_TITLE_ANSWER, id);
  }
}

/** Reopens problem reports that were open before a deleted title was restored via Undo or Recycle. */
export function reopenReportsForRestoredItem(db: Database, removed: RemovedRows, restoredItemId: number): void {
  const ids = removed.links
    .filter(
      (link) =>
        link.table === "problem_reports" &&
        link.foreignKey.column === "item_id" &&
        (link.row.closed_at ?? null) === null,
    )
    .map((link) => Number(link.row.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) {
    return;
  }
  const stmt = db.prepare(
    "UPDATE problem_reports SET closed_at = NULL, answer = NULL WHERE id = ? AND item_id = ? AND answer = ?",
  );
  for (const id of ids) {
    try {
      stmt.run(id, restoredItemId, DELETED_TITLE_ANSWER);
    } catch (error) {
      if (!isConstraintError(error)) {
        throw error;
      }
    }
  }
}

function insertProblemReport(
  deps: { readonly db: Database; readonly settings: SettingsService; readonly sources: RequestSources },
  target: ReportableTarget,
  input: CreateReportInput,
): CreateReportResult {
  const { db, settings, sources } = deps;
  const { userId, reason, seasonNumber, episodeNumber, note } = input;
  const duplicate = db
    .query<{ one: number }, [string, number, number, number]>(
      `SELECT 1 AS one FROM problem_reports
       WHERE user_id = ? AND item_id = ?
         AND COALESCE(season_number, -1) = ?
         AND COALESCE(episode_number, -1) = ?
         AND closed_at IS NULL
       LIMIT 1`,
    )
    .get(userId, target.itemId, seasonNumber ?? -1, episodeNumber ?? -1);
  if (duplicate !== null) {
    return { ok: false, code: "duplicate" };
  }
  const openCount =
    db
      .query<{ count: number }, [string, string]>(
        `SELECT COUNT(*) AS count
         FROM problem_reports p
         LEFT JOIN items i ON i.id = p.item_id
         WHERE p.user_id = ? AND p.closed_at IS NULL
           AND COALESCE(i.module, p.library) IN (SELECT value FROM json_each(?))`,
      )
      .get(userId, activeLibrariesJson(sources))?.count ?? 0;
  if (openCount >= readCoreSettings(settings).openRequests) {
    return { ok: false, code: "limit" };
  }
  try {
    const insertedId = Number(
      db
        .prepare(
          `INSERT INTO problem_reports
           (user_id, request_id, item_id, library, title, year, detail, picture, season_number, episode_number, reason, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          target.request.id,
          target.itemId,
          target.library,
          target.request.title,
          target.request.year,
          target.request.detail,
          target.request.picture,
          seasonNumber,
          episodeNumber,
          reason,
          sanitizeReportText(note, MAX_REPORT_NOTE_LENGTH),
          new Date().toISOString(),
        ).lastInsertRowid,
    );
    const created = db.query<ReportDbRow, [number]>(`${REPORT_SELECT} WHERE p.id = ?`).get(insertedId);
    const mapped = created === null ? null : mapRow(created, sources);
    return mapped === null ? { ok: false, code: "unavailable" } : { ok: true, report: mapped };
  } catch (error) {
    if (isConstraintError(error)) {
      return { ok: false, code: "duplicate" };
    }
    throw error;
  }
}

function closeProblemReport(
  db: Database,
  sources: RequestSources,
  input: { readonly id: number; readonly answer: string },
): AdminProblemReport | null {
  if (!Number.isInteger(input.id) || input.id <= 0 || sources.size === 0) {
    return null;
  }
  return db.transaction((): AdminProblemReport | null => {
    const existing = db
      .query<ReportDbRow, [number]>(`${REPORT_SELECT} WHERE p.id = ? AND p.closed_at IS NULL`)
      .get(input.id);
    if (existing === null || !isLibraryModule(existing.library) || !sources.has(existing.library)) {
      return null;
    }
    const cleaned = sanitizeReportText(input.answer, MAX_REPORT_ANSWER_LENGTH);
    const closedAt = new Date().toISOString();
    const answer = cleaned === "" ? null : cleaned;
    const result = db
      .prepare("UPDATE problem_reports SET closed_at = ?, answer = ? WHERE id = ? AND closed_at IS NULL")
      .run(closedAt, answer, input.id);
    if (result.changes === 0) {
      return null;
    }
    return mapRow({ ...existing, closed_at: closedAt, answer }, sources);
  })();
}

interface ProblemReportsDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly sources: RequestSources;
  readonly requests: Requests;
}

function reportableIdsFor(
  deps: Pick<ProblemReportsDeps, "db" | "sources">,
  memberRequests: readonly MemberRequest[],
): ReadonlySet<number> {
  const withItem = memberRequests.flatMap((request) => {
    const itemId = deps.sources.get(request.library)?.itemId(request.providerId) ?? null;
    return itemId === null ? [] : [{ request, itemId }];
  });
  const modules = itemModulesById(
    deps.db,
    withItem.map(({ itemId }) => itemId),
  );
  const activeWithItem = withItem.filter(({ itemId }) => {
    const library = modules.get(itemId);
    return library !== undefined && deps.sources.has(library);
  });
  const seriesIdsToCheck = activeWithItem
    .filter(({ request, itemId }) => request.state !== "ready" && holdsSeries(modules.get(itemId) ?? request.library))
    .map(({ itemId }) => itemId);
  const hasFiles = seriesIdsWithFiles(deps.db, seriesIdsToCheck);
  return new Set(
    activeWithItem
      .filter(({ request, itemId }) => request.state === "ready" || hasFiles.has(itemId))
      .map(({ request }) => request.id),
  );
}

function findReportableTarget(deps: ProblemReportsDeps, userId: string, requestId: number): ReportableTarget | null {
  if (!Number.isInteger(requestId) || requestId <= 0) {
    return null;
  }
  const request = deps.requests.listOf(userId).find((entry) => entry.id === requestId);
  const itemId = request === undefined ? null : (deps.sources.get(request.library)?.itemId(request.providerId) ?? null);
  if (request === undefined || itemId === null) {
    return null;
  }
  const library = itemModulesById(deps.db, [itemId]).get(itemId);
  if (library === undefined || !deps.sources.has(library)) {
    return null;
  }
  const reportable =
    request.state === "ready" || (holdsSeries(library) && seriesIdsWithFiles(deps.db, [itemId]).has(itemId));
  if (!reportable) {
    return null;
  }
  const seasons = holdsSeries(library) ? reportableSeasonsFor(deps.db, deps.settings, itemId) : [];
  return { request, itemId, library, seasons };
}

export function createProblemReports(deps: ProblemReportsDeps): ProblemReports {
  const { db, settings, sources } = deps;
  const findReportable = (userId: string, requestId: number): ReportableTarget | null =>
    findReportableTarget(deps, userId, requestId);

  return {
    reportableRequestIds: (memberRequests) => reportableIdsFor(deps, memberRequests),
    findReportable,
    create: (input) =>
      db.transaction((): CreateReportResult => {
        const target = findReportable(input.userId, input.requestId);
        if (target === null) {
          return { ok: false, code: "unavailable" };
        }
        if (parseProblemReason(input.reason) === null) {
          return { ok: false, code: "invalid_reason" };
        }
        if (
          !scopeMatches({
            library: target.library,
            seasons: target.seasons,
            seasonNumber: input.seasonNumber,
            episodeNumber: input.episodeNumber,
          })
        ) {
          return { ok: false, code: "invalid_scope" };
        }
        return insertProblemReport({ db, settings, sources }, target, input);
      })(),
    listOf: (userId) =>
      db
        .query<ReportDbRow, [string]>(
          `${REPORT_SELECT} WHERE p.user_id = ? ORDER BY (p.closed_at IS NOT NULL) ASC, p.id DESC`,
        )
        .all(userId)
        .flatMap((row) => mapRow(row, sources) ?? []),
    open: () =>
      db
        .query<ReportDbRow, []>(`${REPORT_SELECT} WHERE p.closed_at IS NULL ORDER BY p.id ASC`)
        .all()
        .flatMap((row) => mapRow(row, sources) ?? []),
    openCount: () =>
      sources.size === 0
        ? 0
        : (db
            .query<{ count: number }, [string]>(
              `SELECT COUNT(*) AS count
               FROM problem_reports p
               LEFT JOIN items i ON i.id = p.item_id
               WHERE p.closed_at IS NULL
                 AND COALESCE(i.module, p.library) IN (SELECT value FROM json_each(?))`,
            )
            .get(activeLibrariesJson(sources))?.count ?? 0),
    close: (id, answer) => closeProblemReport(db, sources, { id, answer }),
  };
}
