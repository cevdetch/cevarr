import type { Database } from "bun:sqlite";
import type {
  CreateQualityProfileInput,
  Quality,
  QualityProfile,
  UpdateQualityProfileInput,
} from "./types";

interface QualityProfileDbRow {
  readonly id: number;
  readonly name: string;
  readonly media_type: string;
  readonly qualities: string;
  readonly codec_preference: string;
  readonly hdr_preference: string;
  readonly languages: string;
  readonly cutoff: number;
  readonly created_at: string;
}

interface BlocklistDbRow {
  readonly id: number;
  readonly item_id: number | null;
  readonly release_title: string;
  readonly indexer_id: number | null;
  readonly reason: string;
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

function isMediaType(value: unknown): value is "movies" | "tv" {
  return value === "movies" || value === "tv";
}

function mapRow(row: QualityProfileDbRow): QualityProfile {
  return {
    id: row.id,
    name: row.name,
    mediaType: isMediaType(row.media_type) ? row.media_type : "movies",
    qualities: parseQualities(row.qualities),
    codecPreference: parseJsonArray(row.codec_preference),
    hdrPreference: parseJsonArray(row.hdr_preference),
    languages: parseJsonArray(row.languages),
    cutoff: row.cutoff,
    createdAt: row.created_at,
  };
}

export interface ReleasesRepository {
  readonly createQualityProfile: (input: CreateQualityProfileInput) => QualityProfile;
  readonly listQualityProfiles: () => readonly QualityProfile[];
  readonly listQualityProfilesByMediaType: (
    mediaType: "movies" | "tv",
  ) => readonly QualityProfile[];
  readonly findQualityProfile: (id: number) => QualityProfile | null;
  readonly updateQualityProfile: (
    id: number,
    input: UpdateQualityProfileInput,
  ) => QualityProfile | null;
  readonly deleteQualityProfile: (id: number) => boolean;
  readonly addToBlocklist: (input: {
    readonly itemId: number | null;
    readonly releaseTitle: string;
    readonly indexerId: number | null;
    readonly reason: string;
  }) => void;
  readonly removeFromBlocklist: (id: number) => boolean;
  readonly isBlocklisted: (releaseTitle: string) => boolean;
  readonly listBlocklist: () => readonly BlocklistDbRow[];
  readonly setItemQualityProfile: (itemId: number, profileId: number | null) => void;
  readonly findItemQualityProfile: (itemId: number) => QualityProfile | null;
}

export function createReleasesRepository(db: Database): ReleasesRepository {
  return {
    createQualityProfile(input: CreateQualityProfileInput): QualityProfile {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO quality_profiles (name, media_type, qualities, codec_preference, hdr_preference, languages, cutoff, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.mediaType,
          JSON.stringify(input.qualities),
          JSON.stringify(input.codecPreference),
          JSON.stringify(input.hdrPreference),
          JSON.stringify(input.languages),
          input.cutoff,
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
        .prepare<QualityProfileDbRow, []>(
          "SELECT * FROM quality_profiles ORDER BY media_type, name",
        )
        .all();
      return rows.map((row) => mapRow(row));
    },

    listQualityProfilesByMediaType(mediaType: "movies" | "tv"): readonly QualityProfile[] {
      const rows = db
        .prepare<QualityProfileDbRow, [string]>(
          "SELECT * FROM quality_profiles WHERE media_type = ? ORDER BY name",
        )
        .all(mediaType);
      return rows.map((row) => mapRow(row));
    },

    findQualityProfile(id: number): QualityProfile | null {
      const row = db
        .prepare<QualityProfileDbRow, [number]>("SELECT * FROM quality_profiles WHERE id = ?")
        .get(id);
      if (row === null || row === undefined) {
        return null;
      }
      return mapRow(row);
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
      if (input.languages !== undefined) {
        fields.push("languages = ?");
        values.push(JSON.stringify(input.languages));
      }
      if (input.cutoff !== undefined) {
        fields.push("cutoff = ?");
        values.push(input.cutoff);
      }

      if (fields.length === 0) {
        return existing;
      }

      db.prepare(`UPDATE quality_profiles SET ${fields.join(", ")} WHERE id = ?`).run(
        ...values,
        id,
      );
      return this.findQualityProfile(id);
    },

    deleteQualityProfile(id: number): boolean {
      const result = db.prepare("DELETE FROM quality_profiles WHERE id = ?").run(id);
      return (result.changes ?? 0) > 0;
    },

    addToBlocklist(input: {
      readonly itemId: number | null;
      readonly releaseTitle: string;
      readonly indexerId: number | null;
      readonly reason: string;
    }): void {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO blocklist (item_id, release_title, indexer_id, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(input.itemId ?? null, input.releaseTitle, input.indexerId ?? null, input.reason, now);
    },

    removeFromBlocklist(id: number): boolean {
      const result = db.prepare("DELETE FROM blocklist WHERE id = ?").run(id);
      return (result.changes ?? 0) > 0;
    },

    isBlocklisted(releaseTitle: string): boolean {
      const row = db
        .prepare<{ id: number }, [string]>(
          "SELECT id FROM blocklist WHERE release_title = ? LIMIT 1",
        )
        .get(releaseTitle);
      return row !== null && row !== undefined;
    },

    listBlocklist(): readonly BlocklistDbRow[] {
      const rows = db
        .prepare<BlocklistDbRow, []>("SELECT * FROM blocklist ORDER BY created_at DESC")
        .all();
      return rows;
    },

    setItemQualityProfile(itemId: number, profileId: number | null): void {
      db.prepare("UPDATE items SET quality_profile_id = ? WHERE id = ?").run(
        profileId ?? null,
        itemId,
      );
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
      return mapRow(row);
    },
  };
}
