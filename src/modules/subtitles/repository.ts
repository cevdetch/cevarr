import type { Database } from "bun:sqlite";
import { VIDEO_MODULES } from "../../core/libraries";
import { candidateKey } from "./release-match";
import type { EmbeddedSubtitle, SubtitleVariant } from "../../core/matroska";
import { VARIANTS } from "./settings";
import type { SubtitleMatchLevel, SubtitleWish } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a language that was not found is searched on every run. */
const FRESH_MISS_MS = 21 * DAY_MS;
/** How often an older miss is searched again. */
const OLD_MISS_MS = 7 * DAY_MS;
/** How long runs leave a file whose download gave no subtitle. */
const WAIT_MS = 7 * 24 * 60 * 60 * 1000;

export interface EpisodeNumbers {
  readonly season: number;
  readonly episode: number;
  readonly tvdbSeason: number | null;
  readonly tvdbEpisode: number | null;
}

/** A library file with what searching for it needs. */
export interface VideoFile {
  readonly mediaFileId: number;
  readonly itemId: number;
  readonly module: string;
  readonly type: string;
  readonly title: string;
  readonly year: number | null;
  /** The TVDB id the library stores for a series. */
  readonly tvdbId: number | null;
  /** Which catalogue the id below belongs to. */
  readonly idProvider: string;
  readonly providerId: string;
  readonly path: string;
  readonly relativePath: string;
  readonly importedAt: string;
  /** The title of the download the file came from. */
  readonly releaseTitle: string | null;
  readonly monitored: boolean;
  readonly excluded: boolean;
  readonly episodes: readonly EpisodeNumbers[];
}

export interface Probe {
  readonly size: number;
  readonly mtimeMs: number;
  /** Null when the container cannot be read. */
  readonly tracks: readonly EmbeddedSubtitle[] | null;
  readonly moviehash: string | null;
}

export interface SubtitleFileRow {
  readonly id: number;
  readonly videoPath: string;
  readonly path: string;
  readonly language: string;
  readonly variant: SubtitleVariant;
  readonly provider: string;
  readonly providerFileId: string;
  readonly releaseName: string;
  readonly match: SubtitleMatchLevel;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface NewSubtitleFile extends Omit<SubtitleFileRow, "id" | "createdAt"> {
  readonly mediaFileId: number;
}

export type SubtitleHistoryEvent = "downloaded" | "removed" | "blocked";

export interface HistoryInput {
  readonly itemId: number;
  readonly mediaFileId: number | null;
  readonly event: SubtitleHistoryEvent;
  readonly language: string;
  readonly variant: SubtitleVariant;
  readonly releaseName: string;
  readonly provider: string;
  readonly providerFileId: string;
}

export interface HistoryRow extends HistoryInput {
  readonly id: number;
  readonly module: string;
  readonly title: string;
  readonly createdAt: string;
}

export interface MissingRow {
  readonly mediaFileId: number;
  readonly itemId: number;
  readonly module: string;
  readonly title: string;
  readonly relativePath: string;
  readonly episodes: readonly { readonly season: number; readonly episode: number }[];
  readonly wishes: readonly SubtitleWish[];
  readonly lastSearchedAt: string | null;
}

export interface Page<Row> {
  readonly rows: readonly Row[];
  readonly total: number;
}

export interface PageRequest {
  readonly limit: number;
  readonly offset: number;
}

interface VideoDbRow extends Omit<VideoFile, "monitored" | "excluded" | "episodes"> {
  readonly monitored: number;
  readonly excluded: number;
}

interface EpisodeDbRow extends EpisodeNumbers {
  readonly mediaFileId: number;
}

interface ProbeDbRow extends Omit<Probe, "tracks"> {
  readonly tracks: string | null;
}

interface MissingDbRow extends Omit<MissingRow, "episodes" | "wishes"> {
  readonly wishes: string;
}

const MODULE_LIST = VIDEO_MODULES.map((module) => `'${module}'`).join(", ");

const VIDEO_SELECT = `SELECT mf.id AS mediaFileId, i.id AS itemId, i.module, i.type, i.title, i.year,
    (SELECT sr.tvdb_id FROM series sr WHERE sr.item_id = i.id) AS tvdbId,
    i.provider AS idProvider, i.provider_id AS providerId, mf.path, mf.relative_path AS relativePath,
    mf.imported_at AS importedAt, d.release_title AS releaseTitle, i.monitor AS monitored,
    EXISTS (SELECT 1 FROM subtitle_exclusions x WHERE x.item_id = i.id) AS excluded
  FROM media_files mf
  JOIN items i ON i.id = mf.item_id AND i.module IN (${MODULE_LIST})
  LEFT JOIN downloads d ON d.id = mf.source_download_id`;

const EPISODE_SELECT = `SELECT ef.media_file_id AS mediaFileId, s.season_number AS season,
    e.episode_number AS episode, e.tvdb_season_number AS tvdbSeason,
    e.tvdb_episode_number AS tvdbEpisode
  FROM episode_files ef
  JOIN episodes e ON e.id = ef.episode_id
  JOIN seasons s ON s.id = e.season_id`;

/** Files whose missing languages are listed and searched. */
const ELIGIBLE = `i.monitor = 1
  AND NOT EXISTS (SELECT 1 FROM subtitle_exclusions x WHERE x.item_id = i.id)`;

const MISSING_FROM = `FROM subtitle_searches ss
  JOIN media_files mf ON mf.id = ss.media_file_id
  JOIN items i ON i.id = mf.item_id
  WHERE ${ELIGIBLE}`;

function toVideo(row: VideoDbRow, episodes: readonly EpisodeNumbers[]): VideoFile {
  return { ...row, monitored: row.monitored !== 0, excluded: row.excluded !== 0, episodes };
}

function isTrackList(value: unknown): value is EmbeddedSubtitle[] {
  return Array.isArray(value);
}

/** Null when the container could not be read, and for a value that is not a list. */
function parseTracks(stored: string | null): EmbeddedSubtitle[] | null {
  const value: unknown = JSON.parse(stored ?? "null");
  return isTrackList(value) ? value : null;
}

function parseWishes(list: string): SubtitleWish[] {
  return list.split(",").map((entry) => {
    const [language = "", variant = "normal"] = entry.split(":");
    return { language, variant: VARIANTS.find((known) => known === variant) ?? "normal" };
  });
}

function toMissing(row: MissingDbRow, episodes: readonly EpisodeDbRow[]): MissingRow {
  return {
    ...row,
    wishes: parseWishes(row.wishes),
    episodes: episodes.filter((episode) => episode.mediaFileId === row.mediaFileId),
  };
}

export interface SubtitleRepository {
  readonly findVideo: (mediaFileId: number) => VideoFile | null;
  /** Every library file, the most recently imported first. */
  readonly listVideoIds: () => number[];
  readonly findProbe: (mediaFileId: number) => Probe | null;
  readonly saveProbe: (mediaFileId: number, probe: Probe) => void;
  readonly clearSearches: (mediaFileId: number) => void;
  /** Keeps one row per missing language; rows of met languages go away. */
  readonly syncSearches: (mediaFileId: number, missing: readonly SubtitleWish[]) => void;
  /** Drops the rows of languages that are no longer configured. */
  readonly pruneSearches: (wanted: readonly SubtitleWish[]) => void;
  readonly dueSearches: (mediaFileId: number) => SubtitleWish[];
  readonly recordMiss: (mediaFileId: number, wish: SubtitleWish) => void;
  /** Null for a file that no run has tried. */
  readonly lastAttemptAt: (mediaFileId: number) => string | null;
  readonly recordAttempt: (mediaFileId: number) => void;
  /** Keeps runs off a tried file for a week. */
  readonly startWait: (mediaFileId: number) => void;
  readonly clearWait: (mediaFileId: number) => void;
  /** When runs take the file up again; null when nothing holds them off. */
  readonly waitUntil: (mediaFileId: number) => string | null;
  readonly countMissing: () => number;
  readonly listMissing: (page: PageRequest) => Page<MissingRow>;
  readonly findSubtitleFiles: (videoPath: string) => SubtitleFileRow[];
  /** Replaces the record of a file that was at this path before. */
  readonly addSubtitleFile: (input: NewSubtitleFile) => void;
  readonly deleteSubtitleFile: (id: number) => void;
  readonly block: (entry: {
    readonly provider: string;
    readonly fileId: string;
    readonly releaseName: string;
  }) => void;
  readonly unblock: (entry: { readonly provider: string; readonly fileId: string }) => void;
  /** Keys as `candidateKey` builds them. */
  readonly blocklisted: () => Set<string>;
  readonly setExcluded: (itemId: number, excluded: boolean) => void;
  /** Skipped when the item is gone: its history went with it. */
  readonly addHistory: (entry: HistoryInput) => void;
  readonly listHistory: (page: PageRequest) => Page<HistoryRow>;
}

// eslint-disable-next-line eslint/max-lines-per-function -- one place for the module's SQL
export function createSubtitleRepository(db: Database, now: () => number): SubtitleRepository {
  const timestamp = (): string => new Date(now()).toISOString();

  function findEpisodes(mediaFileId: number): EpisodeDbRow[] {
    return db
      .prepare<EpisodeDbRow, [number]>(
        `${EPISODE_SELECT} WHERE ef.media_file_id = ? ORDER BY season, episode`,
      )
      .all(mediaFileId);
  }

  return {
    findVideo(mediaFileId: number): VideoFile | null {
      const row = db
        .prepare<VideoDbRow, [number]>(`${VIDEO_SELECT} WHERE mf.id = ?`)
        .get(mediaFileId);
      return row === null ? null : toVideo(row, findEpisodes(mediaFileId));
    },

    listVideoIds(): number[] {
      return db
        .prepare<{ id: number }, []>(
          `SELECT mf.id FROM media_files mf
           JOIN items i ON i.id = mf.item_id AND i.module IN (${MODULE_LIST})
           ORDER BY mf.imported_at DESC, mf.id DESC`,
        )
        .all()
        .map((row) => row.id);
    },

    findProbe(mediaFileId: number): Probe | null {
      const row = db
        .prepare<ProbeDbRow, [number]>(
          `SELECT size, mtime_ms AS mtimeMs, tracks, moviehash
           FROM subtitle_probes WHERE media_file_id = ?`,
        )
        .get(mediaFileId);
      if (row === null) {
        return null;
      }
      return { ...row, tracks: parseTracks(row.tracks) };
    },

    saveProbe(mediaFileId: number, probe: Probe): void {
      db.prepare(
        `INSERT OR REPLACE INTO subtitle_probes (media_file_id, size, mtime_ms, tracks, moviehash)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        mediaFileId,
        probe.size,
        probe.mtimeMs,
        probe.tracks === null ? null : JSON.stringify(probe.tracks),
        probe.moviehash,
      );
    },

    clearSearches(mediaFileId: number): void {
      db.prepare("DELETE FROM subtitle_searches WHERE media_file_id = ?").run(mediaFileId);
    },

    syncSearches(mediaFileId: number, missing: readonly SubtitleWish[]): void {
      const keep = new Set(missing.map((wish) => `${wish.language}:${wish.variant}`));
      db.transaction(() => {
        const rows = db
          .prepare<SubtitleWish, [number]>(
            "SELECT language, variant FROM subtitle_searches WHERE media_file_id = ?",
          )
          .all(mediaFileId);
        for (const row of rows) {
          if (!keep.has(`${row.language}:${row.variant}`)) {
            db.prepare(
              `DELETE FROM subtitle_searches
               WHERE media_file_id = ? AND language = ? AND variant = ?`,
            ).run(mediaFileId, row.language, row.variant);
          }
        }
        for (const wish of missing) {
          db.prepare(
            `INSERT OR IGNORE INTO subtitle_searches (media_file_id, language, variant)
             VALUES (?, ?, ?)`,
          ).run(mediaFileId, wish.language, wish.variant);
        }
      })();
    },

    pruneSearches(wanted: readonly SubtitleWish[]): void {
      const keep = JSON.stringify(wanted.map((wish) => `${wish.language}:${wish.variant}`));
      db.prepare(
        `DELETE FROM subtitle_searches
         WHERE language || ':' || variant NOT IN (SELECT value FROM json_each(?))`,
      ).run(keep);
    },

    dueSearches(mediaFileId: number): SubtitleWish[] {
      const fresh = new Date(now() - FRESH_MISS_MS).toISOString();
      const old = new Date(now() - OLD_MISS_MS).toISOString();
      return db
        .prepare<SubtitleWish, [number, string, string]>(
          `SELECT language, variant FROM subtitle_searches
           WHERE media_file_id = ?
             AND (last_searched_at IS NULL OR first_missed_at > ? OR last_searched_at < ?)`,
        )
        .all(mediaFileId, fresh, old);
    },

    lastAttemptAt(mediaFileId: number): string | null {
      const row = db
        .prepare<{ last: string }, [number]>(
          "SELECT last_attempt_at AS last FROM subtitle_attempts WHERE media_file_id = ?",
        )
        .get(mediaFileId);
      return row?.last ?? null;
    },

    recordAttempt(mediaFileId: number): void {
      db.prepare(
        `INSERT INTO subtitle_attempts (media_file_id, last_attempt_at) VALUES (?, ?)
         ON CONFLICT (media_file_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
      ).run(mediaFileId, timestamp());
    },

    startWait(mediaFileId: number): void {
      db.prepare("UPDATE subtitle_attempts SET wait_until = ? WHERE media_file_id = ?").run(
        new Date(now() + WAIT_MS).toISOString(),
        mediaFileId,
      );
    },

    clearWait(mediaFileId: number): void {
      db.prepare("UPDATE subtitle_attempts SET wait_until = NULL WHERE media_file_id = ?").run(
        mediaFileId,
      );
    },

    waitUntil(mediaFileId: number): string | null {
      const row = db
        .prepare<{ until: string }, [number, string]>(
          `SELECT wait_until AS until FROM subtitle_attempts
           WHERE media_file_id = ? AND wait_until > ?`,
        )
        .get(mediaFileId, timestamp());
      return row?.until ?? null;
    },

    recordMiss(mediaFileId: number, wish: SubtitleWish): void {
      const time = timestamp();
      db.prepare(
        `UPDATE subtitle_searches
         SET first_missed_at = COALESCE(first_missed_at, ?), last_searched_at = ?
         WHERE media_file_id = ? AND language = ? AND variant = ?`,
      ).run(time, time, mediaFileId, wish.language, wish.variant);
    },

    countMissing(): number {
      return (
        db.prepare<{ total: number }, []>(`SELECT COUNT(*) AS total ${MISSING_FROM}`).get()
          ?.total ?? 0
      );
    },

    listMissing({ limit, offset }: PageRequest): Page<MissingRow> {
      const total =
        db
          .prepare<{ total: number }, []>(
            `SELECT COUNT(DISTINCT ss.media_file_id) AS total ${MISSING_FROM}`,
          )
          .get()?.total ?? 0;
      const rows = db
        .prepare<MissingDbRow, [number, number]>(
          `SELECT mf.id AS mediaFileId, i.id AS itemId, i.module, i.title,
             mf.relative_path AS relativePath,
             group_concat(ss.language || ':' || ss.variant) AS wishes,
             max(ss.last_searched_at) AS lastSearchedAt
           ${MISSING_FROM}
           GROUP BY mf.id
           ORDER BY mf.imported_at DESC, mf.id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(limit, offset);
      const episodes = db
        .prepare<EpisodeDbRow, [string]>(
          `${EPISODE_SELECT}
           WHERE ef.media_file_id IN (SELECT value FROM json_each(?))
           ORDER BY season, episode`,
        )
        .all(JSON.stringify(rows.map((row) => row.mediaFileId)));
      return {
        total,
        rows: rows.map((row) => toMissing(row, episodes)),
      };
    },

    findSubtitleFiles(videoPath: string): SubtitleFileRow[] {
      const rows = db
        .prepare<SubtitleFileRow, [string]>(
          `SELECT id, video_path AS videoPath, path, language, variant, provider,
             provider_file_id AS providerFileId, release_name AS releaseName, match, sha256,
             created_at AS createdAt
           FROM subtitle_files WHERE video_path = ? ORDER BY path`,
        )
        .all(videoPath);
      const files: SubtitleFileRow[] = [];
      for (const row of rows) {
        files.push({
          id: row.id,
          videoPath: row.videoPath,
          path: row.path,
          language: row.language,
          variant: row.variant,
          provider: row.provider,
          providerFileId: row.providerFileId,
          releaseName: row.releaseName,
          match: row.match,
          sha256: row.sha256,
          createdAt: row.createdAt,
        });
      }
      return files;
    },

    addSubtitleFile(input: NewSubtitleFile): void {
      db.prepare("DELETE FROM subtitle_files WHERE path = ?").run(input.path);
      db.prepare(
        `INSERT INTO subtitle_files (media_file_id, video_path, path, language, variant, provider,
           provider_file_id, release_name, match, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.mediaFileId,
        input.videoPath,
        input.path,
        input.language,
        input.variant,
        input.provider,
        input.providerFileId,
        input.releaseName,
        input.match,
        input.sha256,
        timestamp(),
      );
    },

    deleteSubtitleFile(id: number): void {
      db.prepare("DELETE FROM subtitle_files WHERE id = ?").run(id);
    },

    block(entry: {
      readonly provider: string;
      readonly fileId: string;
      readonly releaseName: string;
    }): void {
      db.prepare(
        `INSERT OR IGNORE INTO subtitle_blocklist (provider, provider_file_id, release_name, created_at)
         VALUES (?, ?, ?, ?)`,
      ).run(entry.provider, entry.fileId, entry.releaseName, timestamp());
    },

    unblock(entry: { readonly provider: string; readonly fileId: string }): void {
      db.prepare("DELETE FROM subtitle_blocklist WHERE provider = ? AND provider_file_id = ?").run(
        entry.provider,
        entry.fileId,
      );
    },

    blocklisted(): Set<string> {
      const rows = db
        .prepare<{ provider: string; fileId: string }, []>(
          "SELECT provider, provider_file_id AS fileId FROM subtitle_blocklist",
        )
        .all();
      return new Set(rows.map((row) => candidateKey(row)));
    },

    setExcluded(itemId: number, excluded: boolean): void {
      db.prepare(
        excluded
          ? "INSERT OR IGNORE INTO subtitle_exclusions (item_id) VALUES (?)"
          : "DELETE FROM subtitle_exclusions WHERE item_id = ?",
      ).run(itemId);
    },

    addHistory(entry: HistoryInput): void {
      db.prepare(
        `INSERT INTO subtitle_history (item_id, media_file_id, event, language, variant,
           release_name, provider, provider_file_id, created_at)
         SELECT id, (SELECT id FROM media_files WHERE id = ?), ?, ?, ?, ?, ?, ?, ?
         FROM items WHERE id = ?`,
      ).run(
        entry.mediaFileId,
        entry.event,
        entry.language,
        entry.variant,
        entry.releaseName,
        entry.provider,
        entry.providerFileId,
        timestamp(),
        entry.itemId,
      );
    },

    listHistory({ limit, offset }: PageRequest): Page<HistoryRow> {
      const total =
        db.prepare<{ total: number }, []>("SELECT COUNT(*) AS total FROM subtitle_history").get()
          ?.total ?? 0;
      const rows = db
        .prepare<HistoryRow, [number, number]>(
          `SELECT h.id, h.item_id AS itemId, h.media_file_id AS mediaFileId, h.event, h.language,
             h.variant, h.release_name AS releaseName, h.provider,
             h.provider_file_id AS providerFileId,
             h.created_at AS createdAt, i.module, i.title
           FROM subtitle_history h JOIN items i ON i.id = h.item_id
           ORDER BY h.id DESC LIMIT ? OFFSET ?`,
        )
        .all(limit, offset);
      return { rows, total };
    },
  };
}
