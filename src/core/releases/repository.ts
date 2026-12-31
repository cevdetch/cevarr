import { torrentHash } from "../downloads/info-hash";
import { removeRows } from "../removed-rows";
import type { RemovedRows } from "../removed-rows";
import type { Database } from "bun:sqlite";
import { parseCustomFormatConditions } from "./formats";
import type {
  CreateCustomFormatInput,
  CreateQualityProfileInput,
  CustomFormat,
  CustomFormatCondition,
  Quality,
  QualityProfile,
  QualityProfileFormatScore,
  UpdateQualityProfileInput,
} from "./types";
import { normalizeSizeLimits } from "./size-limits";
import { isLibraryModule } from "../libraries";
import type { LibraryModule } from "../libraries";

interface QualityProfileDbRow {
  readonly id: number;
  readonly name: string;
  readonly media_type: string;
  readonly qualities: string;
  readonly codec_preference: string;
  readonly hdr_preference: string;
  readonly preferred_groups: string;
  readonly prefer_dual_audio: number;
  readonly languages: string;
  readonly cutoff: number;
  readonly quality_delays?: string;
  readonly size_limits: string;
  readonly created_at: string;
}

interface CustomFormatDbRow {
  readonly id: number;
  readonly name: string;
  readonly conditions: string;
  readonly created_at: string;
}

interface ProfileFormatDbRow {
  readonly format_id: number;
  readonly name: string;
  readonly conditions: string;
  readonly score: number;
  readonly refuses: number;
}

interface BlocklistDbRow {
  readonly id: number;
  readonly item_id: number | null;
  readonly release_title: string;
  readonly indexer_id: number | null;
  readonly reason: string;
  readonly info_hash: string;
  readonly created_at: string;
}

function parseJsonArray(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function isQuality(value: unknown): value is Quality {
  return (
    typeof value === "object" &&
    value !== null &&
    "resolution" in value &&
    "source" in value &&
    typeof (value as Record<string, unknown>).resolution === "string" &&
    typeof (value as Record<string, unknown>).source === "string"
  );
}

function parseQualities(value: string): readonly Quality[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const qualities: Quality[] = [];
  for (const item of parsed) {
    if (isQuality(item)) {
      qualities.push(item);
    }
  }
  return qualities;
}

/** Normalize delays to one entry per quality rung (truncated, >= 0, padded). */
function normalizeDelays(delays: readonly number[] | undefined, qualityCount: number): readonly number[] {
  const normalized: number[] = [];
  for (let index = 0; index < qualityCount; index += 1) {
    const value = delays?.[index];
    normalized.push(value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);
  }
  return normalized;
}

function parseDelays(value: string | undefined, qualityCount: number): readonly number[] {
  if (value === undefined) {
    return normalizeDelays(undefined, qualityCount);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return normalizeDelays(undefined, qualityCount);
  }
  if (!Array.isArray(parsed)) {
    return normalizeDelays(undefined, qualityCount);
  }
  const numbers: number[] = [];
  for (const entry of parsed) {
    numbers.push(typeof entry === "number" && Number.isFinite(entry) ? Math.trunc(entry) : 0);
  }
  return normalizeDelays(numbers, qualityCount);
}

function parseConditions(value: string): readonly CustomFormatCondition[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return [];
  }
  return parseCustomFormatConditions(parsed) ?? [];
}

function libraryOf(row: QualityProfileDbRow): LibraryModule {
  if (!isLibraryModule(row.media_type)) {
    throw new Error(`Quality profile ${String(row.id)} belongs to no library`);
  }
  return row.media_type;
}

function mapRow(row: QualityProfileDbRow, formatScores: readonly QualityProfileFormatScore[] = []): QualityProfile {
  const qualities = parseQualities(row.qualities);
  return {
    id: row.id,
    name: row.name,
    mediaType: libraryOf(row),
    qualities,
    codecPreference: parseJsonArray(row.codec_preference),
    hdrPreference: parseJsonArray(row.hdr_preference),
    preferredGroups: parseJsonArray(row.preferred_groups),
    preferDualAudio: row.prefer_dual_audio === 1,
    languages: parseJsonArray(row.languages),
    cutoff: row.cutoff,
    qualityDelays: parseDelays(row.quality_delays, qualities.length),
    sizeLimits: normalizeSizeLimits(JSON.parse(row.size_limits), qualities.length),
    createdAt: row.created_at,
    formatScores,
  };
}

function mapCustomFormatRow(row: CustomFormatDbRow): CustomFormat {
  return {
    id: row.id,
    name: row.name,
    conditions: parseConditions(row.conditions),
    createdAt: row.created_at,
  };
}

/** What a profile makes of the releases that match a format. */
export interface ProfileFormatInput {
  readonly formatId: number;
  readonly score: number;
  readonly refuses?: boolean;
}

export interface ReleasesRepository {
  readonly createQualityProfile: (input: CreateQualityProfileInput) => QualityProfile;
  readonly listQualityProfiles: () => readonly QualityProfile[];
  readonly listQualityProfilesByMediaType: (mediaType: LibraryModule) => readonly QualityProfile[];
  readonly findQualityProfile: (id: number) => QualityProfile | null;
  readonly updateQualityProfile: (id: number, input: UpdateQualityProfileInput) => QualityProfile | null;
  /** Items that used the profile fall back to the default one. */
  readonly deleteQualityProfile: (id: number) => RemovedRows | null;
  readonly addToBlocklist: (input: {
    readonly itemId: number | null;
    readonly releaseTitle: string;
    readonly indexerId: number | null;
    readonly reason: string;
    /** Normalized torrent info hash; empty for Usenet or unknown. */
    readonly infoHash?: string | null;
    /** When it was blocked; defaults to now. */
    readonly createdAt?: string;
  }) => number;
  readonly removeFromBlocklist: (id: number) => boolean;
  readonly pruneBlocklistOlderThan: (olderThanDays: number) => number;
  readonly isBlocklisted: (releaseTitle: string, infoHash?: string | null) => boolean;
  /** True when the release title and, if given, its torrent hash are both already in the blocklist. */
  readonly isBlocklistCovered: (releaseTitle: string, infoHash?: string | null) => boolean;
  readonly listBlocklist: () => readonly BlocklistDbRow[];
  readonly setItemQualityProfile: (itemId: number, profileId: number | null) => void;
  readonly findItemQualityProfile: (itemId: number) => QualityProfile | null;
  readonly createCustomFormat: (input: CreateCustomFormatInput) => CustomFormat;
  readonly listCustomFormats: () => readonly CustomFormat[];
  readonly findCustomFormat: (id: number) => CustomFormat | null;
  readonly updateCustomFormat: (id: number, input: Partial<CreateCustomFormatInput>) => CustomFormat | null;
  /** Its scores go with it. */
  readonly deleteCustomFormat: (id: number) => RemovedRows | null;
  /** Replace a profile's format scores; one without a score that refuses nothing is dropped. */
  readonly setProfileFormatScores: (profileId: number, scores: readonly ProfileFormatInput[]) => void;
}

function loadProfileFormatScores(db: Database, profileId: number): readonly QualityProfileFormatScore[] {
  const rows = db
    .prepare<ProfileFormatDbRow, [number]>(
      `SELECT qpf.format_id, cf.name, cf.conditions, qpf.score, qpf.refuses
       FROM quality_profile_formats qpf
       JOIN custom_formats cf ON cf.id = qpf.format_id
       WHERE qpf.profile_id = ?
       ORDER BY cf.name`,
    )
    .all(profileId);
  return rows.map((row) => ({
    formatId: row.format_id,
    name: row.name,
    score: row.score,
    refuses: row.refuses === 1,
    conditions: parseConditions(row.conditions),
  }));
}

export function createReleasesRepository(db: Database): ReleasesRepository {
  return {
    createQualityProfile(input: CreateQualityProfileInput): QualityProfile {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO quality_profiles (name, media_type, qualities, codec_preference, hdr_preference, preferred_groups, prefer_dual_audio, languages, cutoff, quality_delays, size_limits, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.mediaType,
          JSON.stringify(input.qualities),
          JSON.stringify(input.codecPreference),
          JSON.stringify(input.hdrPreference),
          JSON.stringify(input.preferredGroups ?? []),
          Number(input.preferDualAudio ?? false),
          JSON.stringify(input.languages),
          input.cutoff,
          JSON.stringify(normalizeDelays(input.qualityDelays, input.qualities.length)),
          JSON.stringify(input.sizeLimits ?? []),
          now,
        );
      const row = db
        .prepare<QualityProfileDbRow, [number]>("SELECT * FROM quality_profiles WHERE id = ?")
        .get(Number(result.lastInsertRowid));
      if (row === null || row === undefined) {
        throw new Error(`Failed to insert quality profile "${input.name}"`);
      }
      return mapRow(row);
    },

    listQualityProfiles(): readonly QualityProfile[] {
      const rows = db
        .prepare<QualityProfileDbRow, []>("SELECT * FROM quality_profiles ORDER BY media_type, name")
        .all();
      return rows.map((row) => mapRow(row, loadProfileFormatScores(db, row.id)));
    },

    listQualityProfilesByMediaType(mediaType: LibraryModule): readonly QualityProfile[] {
      const rows = db
        .prepare<QualityProfileDbRow, [string]>("SELECT * FROM quality_profiles WHERE media_type = ? ORDER BY name")
        .all(mediaType);
      return rows.map((row) => mapRow(row, loadProfileFormatScores(db, row.id)));
    },

    findQualityProfile(id: number): QualityProfile | null {
      const row = db.prepare<QualityProfileDbRow, [number]>("SELECT * FROM quality_profiles WHERE id = ?").get(id);
      if (row === null || row === undefined) {
        return null;
      }
      return mapRow(row, loadProfileFormatScores(db, row.id));
    },

    updateQualityProfile(id: number, input: UpdateQualityProfileInput): QualityProfile | null {
      const existing = this.findQualityProfile(id);
      if (existing === null) {
        return null;
      }

      const fields: string[] = [];
      const values: (string | number)[] = [];

      if (input.name !== undefined) {
        fields.push("name = ?");
        values.push(input.name);
      }
      if (input.qualities !== undefined) {
        fields.push("qualities = ?");
        values.push(JSON.stringify(input.qualities));
      }
      if (input.codecPreference !== undefined) {
        fields.push("codec_preference = ?");
        values.push(JSON.stringify(input.codecPreference));
      }
      if (input.hdrPreference !== undefined) {
        fields.push("hdr_preference = ?");
        values.push(JSON.stringify(input.hdrPreference));
      }
      if (input.preferredGroups !== undefined) {
        fields.push("preferred_groups = ?");
        values.push(JSON.stringify(input.preferredGroups));
      }
      if (input.preferDualAudio !== undefined) {
        fields.push("prefer_dual_audio = ?");
        values.push(Number(input.preferDualAudio));
      }
      if (input.languages !== undefined) {
        fields.push("languages = ?");
        values.push(JSON.stringify(input.languages));
      }
      if (input.cutoff !== undefined) {
        fields.push("cutoff = ?");
        values.push(input.cutoff);
      }
      if (input.qualityDelays !== undefined) {
        const ladder = input.qualities ?? existing.qualities;
        fields.push("quality_delays = ?");
        values.push(JSON.stringify(normalizeDelays(input.qualityDelays, ladder.length)));
      }

      if (input.sizeLimits !== undefined) {
        fields.push("size_limits = ?");
        values.push(JSON.stringify(input.sizeLimits));
      }

      if (fields.length === 0) {
        return existing;
      }

      db.prepare(`UPDATE quality_profiles SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
      return this.findQualityProfile(id);
    },

    deleteQualityProfile(id: number): RemovedRows | null {
      return removeRows(db, "quality_profiles", id);
    },

    addToBlocklist(input: {
      readonly itemId: number | null;
      readonly releaseTitle: string;
      readonly indexerId: number | null;
      readonly reason: string;
      readonly infoHash?: string | null;
      readonly createdAt?: string;
    }): number {
      const createdAt = input.createdAt ?? new Date().toISOString();
      const infoHash = torrentHash(input.infoHash);
      const result = db
        .prepare(
          // The indexer may have been removed since the release was found.
          `INSERT INTO blocklist (item_id, release_title, indexer_id, reason, info_hash, created_at)
           VALUES (?, ?, (SELECT id FROM indexers WHERE id = ?), ?, ?, ?)`,
        )
        .run(input.itemId ?? null, input.releaseTitle, input.indexerId ?? null, input.reason, infoHash, createdAt);
      return Number(result.lastInsertRowid);
    },

    removeFromBlocklist(id: number): boolean {
      const result = db.prepare("DELETE FROM blocklist WHERE id = ?").run(id);
      return (result.changes ?? 0) > 0;
    },

    pruneBlocklistOlderThan(olderThanDays: number): number {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      const result = db.prepare("DELETE FROM blocklist WHERE created_at < ?").run(cutoff);
      return result.changes ?? 0;
    },

    isBlocklisted(releaseTitle: string, infoHash?: string | null): boolean {
      const normalized = torrentHash(infoHash);
      const row =
        normalized === ""
          ? db
              .prepare<{ id: number }, [string]>("SELECT id FROM blocklist WHERE release_title = ? LIMIT 1")
              .get(releaseTitle)
          : db
              .prepare<{ id: number }, [string, string]>(
                "SELECT id FROM blocklist WHERE release_title = ? OR info_hash = ? LIMIT 1",
              )
              .get(releaseTitle, normalized);
      return row !== null && row !== undefined;
    },

    isBlocklistCovered(releaseTitle: string, infoHash?: string | null): boolean {
      const titleRow = db
        .prepare<{ id: number }, [string]>("SELECT id FROM blocklist WHERE release_title = ? LIMIT 1")
        .get(releaseTitle);
      if (titleRow === null || titleRow === undefined) {
        return false;
      }
      const normalized = torrentHash(infoHash);
      if (normalized === "") {
        return true;
      }
      const hashRow = db
        .prepare<{ id: number }, [string]>("SELECT id FROM blocklist WHERE info_hash = ? LIMIT 1")
        .get(normalized);
      return hashRow !== null && hashRow !== undefined;
    },

    listBlocklist(): readonly BlocklistDbRow[] {
      const rows = db.prepare<BlocklistDbRow, []>("SELECT * FROM blocklist ORDER BY created_at DESC, id DESC").all();
      return rows;
    },

    setItemQualityProfile(itemId: number, profileId: number | null): void {
      db.prepare("UPDATE items SET quality_profile_id = ? WHERE id = ?").run(profileId ?? null, itemId);
    },

    findItemQualityProfile(itemId: number): QualityProfile | null {
      const row = db
        .prepare<QualityProfileDbRow, [number]>(
          `SELECT qp.* FROM quality_profiles qp
           JOIN items i ON i.quality_profile_id = qp.id
           WHERE i.id = ?`,
        )
        .get(itemId);
      if (row === null || row === undefined) {
        return null;
      }
      return mapRow(row, loadProfileFormatScores(db, row.id));
    },

    createCustomFormat(input: CreateCustomFormatInput): CustomFormat {
      const now = new Date().toISOString();
      const result = db
        .prepare(`INSERT INTO custom_formats (name, conditions, created_at) VALUES (?, ?, ?)`)
        .run(input.name, JSON.stringify(input.conditions), now);
      const row = db
        .prepare<CustomFormatDbRow, [number]>("SELECT * FROM custom_formats WHERE id = ?")
        .get(Number(result.lastInsertRowid));
      if (row === null || row === undefined) {
        throw new Error(`Failed to insert custom format "${input.name}"`);
      }
      return mapCustomFormatRow(row);
    },

    listCustomFormats(): readonly CustomFormat[] {
      const rows = db.prepare<CustomFormatDbRow, []>("SELECT * FROM custom_formats ORDER BY name").all();
      return rows.map((row) => mapCustomFormatRow(row));
    },

    findCustomFormat(id: number): CustomFormat | null {
      const row = db.prepare<CustomFormatDbRow, [number]>("SELECT * FROM custom_formats WHERE id = ?").get(id);
      if (row === null || row === undefined) {
        return null;
      }
      return mapCustomFormatRow(row);
    },

    updateCustomFormat(id: number, input: Partial<CreateCustomFormatInput>): CustomFormat | null {
      const existing = this.findCustomFormat(id);
      if (existing === null) {
        return null;
      }
      const fields: string[] = [];
      const values: (string | number)[] = [];
      if (input.name !== undefined) {
        fields.push("name = ?");
        values.push(input.name);
      }
      if (input.conditions !== undefined) {
        fields.push("conditions = ?");
        values.push(JSON.stringify(input.conditions));
      }
      if (fields.length > 0) {
        db.prepare(`UPDATE custom_formats SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
      }
      return this.findCustomFormat(id);
    },

    deleteCustomFormat(id: number): RemovedRows | null {
      return removeRows(db, "custom_formats", id);
    },

    setProfileFormatScores(profileId: number, scores: readonly ProfileFormatInput[]): void {
      db.transaction(() => {
        db.prepare("DELETE FROM quality_profile_formats WHERE profile_id = ?").run(profileId);
        const insert = db.prepare(
          `INSERT INTO quality_profile_formats (profile_id, format_id, score, refuses) VALUES (?, ?, ?, ?)`,
        );
        for (const { formatId, score, refuses = false } of scores) {
          if (score === 0 && !refuses) {
            continue;
          }
          insert.run(profileId, formatId, Math.trunc(score), Number(refuses));
        }
      })();
    },
  };
}
