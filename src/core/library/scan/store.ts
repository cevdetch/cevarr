import type { Database } from "bun:sqlite";
import { holdsSeries } from "../../libraries";
import { parseRelease } from "../../releases/parser";
import type { FoundFile } from "./files";
import type { TitleMatch } from "./match";

/** Confidence of a match that needs no look, of one that does, and of none at all. */
const SURE = 100;
const UNSURE = 50;

export interface ScanSession {
  readonly id: number;
  readonly rootFolder: string;
  readonly module: string;
  /** "in_progress" until every title was looked up. */
  readonly status: string;
  readonly monitor: boolean;
  /** Titles found whose files the library has already. */
  readonly knownTitles: number;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

/** One title a scan found, with what it was matched to. */
export interface ScanResult {
  readonly id: number;
  readonly sessionId: number;
  /** The first of its files. */
  readonly relativePath: string;
  readonly fileCount: number;
  readonly size: number;
  /** Empty when nothing was found. */
  readonly matchedProviderId: string;
  readonly matchedTitle: string;
  readonly matchedYear: number | null;
  /** The artist or the authors; empty for videos. */
  readonly matchedBy: string;
  readonly sure: boolean;
  readonly status: string;
}

export interface ScanCounts {
  readonly pending: number;
  /** Those of the pending ones that need no look. */
  readonly sure: number;
  readonly confirmed: number;
  readonly skipped: number;
}

type ResultRow = Omit<ScanResult, "sure"> & { readonly confidence: number };

const RESULTS = `
  SELECT r.id, r.session_id AS sessionId, r.relative_path AS relativePath,
         COUNT(f.id) AS fileCount, COALESCE(SUM(f.size), 0) AS size,
         r.matched_provider_id AS matchedProviderId, r.matched_title AS matchedTitle,
         r.matched_year AS matchedYear, r.matched_by AS matchedBy, r.confidence, r.status
  FROM scan_results r LEFT JOIN scan_result_files f ON f.result_id = r.id`;

function toResult({ confidence, ...row }: ResultRow): ScanResult {
  return { ...row, sure: confidence === SURE };
}

function confidenceOf(match: TitleMatch | null): number {
  if (match === null) {
    return 0;
  }
  return match.sure ? SURE : UNSURE;
}

/** What scans found and what became of it, as the database holds it. */
export interface ScanStore {
  readonly create: (session: {
    readonly rootFolder: string;
    readonly module: string;
    readonly monitor: boolean;
  }) => number;
  readonly session: (sessionId: number) => ScanSession | null;
  readonly setKnownTitles: (sessionId: number, count: number) => void;
  readonly complete: (sessionId: number) => void;
  /** The files that were looked up in the session already. */
  readonly pathsSeen: (sessionId: number) => ReadonlySet<string>;
  readonly addResult: (
    sessionId: number,
    files: readonly FoundFile[],
    outcome: { readonly module: string; readonly match: TitleMatch | null },
  ) => void;
  readonly findResult: (resultId: number) => ScanResult | null;
  /** What waits for a decision first, and of that what needs a look. */
  readonly results: (sessionId: number, limit?: number) => readonly ScanResult[];
  /** The waiting results that need no look. */
  readonly surePending: (sessionId: number) => readonly number[];
  readonly counts: (sessionId: number) => ScanCounts;
  readonly files: (resultId: number) => readonly FoundFile[];
  readonly settle: (resultId: number, status: "confirmed" | "skipped", itemId?: number) => void;
}

type SessionStore = Pick<ScanStore, "create" | "session" | "setKnownTitles" | "complete">;
type ResultWrites = Pick<ScanStore, "addResult" | "settle">;

function sessionStore(db: Database): SessionStore {
  return {
    create: ({ rootFolder, module, monitor }) =>
      Number(
        db
          .query(
            `INSERT INTO scan_sessions (root_folder, module, status, monitor, created_at)
             VALUES (?, ?, 'in_progress', ?, ?)`,
          )
          .run(rootFolder, module, monitor ? 1 : 0, new Date().toISOString()).lastInsertRowid,
      ),
    session: (sessionId): ScanSession | null => {
      const row = db
        .query<Omit<ScanSession, "monitor"> & { readonly monitor: number }, [number]>(
          `SELECT id, root_folder AS rootFolder, module, status, monitor, known_titles AS knownTitles,
                  created_at AS createdAt, completed_at AS completedAt
           FROM scan_sessions WHERE id = ?`,
        )
        .get(sessionId);
      return row === null ? null : { ...row, monitor: row.monitor === 1 };
    },
    setKnownTitles: (sessionId, count): void => {
      db.query("UPDATE scan_sessions SET known_titles = ? WHERE id = ?").run(count, sessionId);
    },
    complete: (sessionId): void => {
      db.query("UPDATE scan_sessions SET status = 'completed', completed_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        sessionId,
      );
    },
  };
}

function resultWrites(db: Database): ResultWrites {
  return {
    addResult: db.transaction((sessionId: number, files: readonly FoundFile[], { module, match }): void => {
      const [first] = files;
      if (first === undefined) {
        return;
      }
      const { lastInsertRowid } = db
        .query(
          `INSERT INTO scan_results (session_id, file_path, relative_path, size, matched_title, matched_year,
                                     matched_by, matched_provider_id, confidence, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          sessionId,
          first.path,
          first.relativePath,
          first.size,
          match?.title ?? "",
          match?.year ?? null,
          match?.by ?? "",
          match?.providerId ?? "",
          confidenceOf(match),
          new Date().toISOString(),
        );
      const insertFile = db.query(
        `INSERT INTO scan_result_files (result_id, file_path, relative_path, size, season_number,
                                        episode_number, parsed_title)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { path, relativePath, size } of files) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        const { season, episode } = holdsSeries(module) ? parseRelease(name) : { season: null, episode: null };
        insertFile.run(Number(lastInsertRowid), path, relativePath, size, season, episode, name);
      }
    }),
    settle: (resultId, status, itemId): void => {
      db.query("UPDATE scan_results SET status = ?, item_id = COALESCE(?, item_id) WHERE id = ?").run(
        status,
        itemId ?? null,
        resultId,
      );
    },
  };
}

function resultReads(db: Database): Omit<ScanStore, keyof SessionStore | keyof ResultWrites> {
  return {
    pathsSeen: (sessionId) =>
      new Set(
        db
          .query<{ path: string }, [number]>(
            `SELECT file_path AS path FROM scan_results WHERE session_id = ?1
             UNION SELECT f.file_path FROM scan_result_files f JOIN scan_results r ON r.id = f.result_id
             WHERE r.session_id = ?1`,
          )
          .all(sessionId)
          .map(({ path }) => path),
      ),
    findResult: (resultId): ScanResult | null => {
      const row = db.query<ResultRow, [number]>(`${RESULTS} WHERE r.id = ? GROUP BY r.id`).get(resultId);
      return row === null ? null : toResult(row);
    },
    results: (sessionId, limit = -1) =>
      db
        .query<ResultRow, [number, number, number]>(
          `${RESULTS} WHERE r.session_id = ? GROUP BY r.id
           ORDER BY r.status <> 'pending', r.confidence >= ?, r.relative_path LIMIT ?`,
        )
        .all(sessionId, SURE, limit)
        .map((row) => toResult(row)),
    surePending: (sessionId) =>
      db
        .query<{ id: number }, [number, number]>(
          "SELECT id FROM scan_results WHERE session_id = ? AND status = 'pending' AND confidence >= ? ORDER BY relative_path",
        )
        .all(sessionId, SURE)
        .map(({ id }) => id),
    counts: (sessionId): ScanCounts =>
      db
        .query<ScanCounts, [number, number]>(
          `SELECT COUNT(*) FILTER (WHERE status = 'pending') AS pending,
                  COUNT(*) FILTER (WHERE status = 'pending' AND confidence >= ?) AS sure,
                  COUNT(*) FILTER (WHERE status = 'confirmed') AS confirmed,
                  COUNT(*) FILTER (WHERE status = 'skipped') AS skipped
           FROM scan_results WHERE session_id = ?`,
        )
        .get(SURE, sessionId) ?? { pending: 0, sure: 0, confirmed: 0, skipped: 0 },
    files: (resultId) =>
      db
        .query<FoundFile, [number]>(
          "SELECT file_path AS path, relative_path AS relativePath, size FROM scan_result_files WHERE result_id = ? ORDER BY file_path",
        )
        .all(resultId),
  };
}

export function createScanStore(db: Database): ScanStore {
  return { ...sessionStore(db), ...resultReads(db), ...resultWrites(db) };
}
