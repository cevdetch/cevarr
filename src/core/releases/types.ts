import type { Release } from "../indexers/types";

export type MediaType = "movies" | "tv";

export interface Quality {
  readonly resolution: string;
  readonly source: string;
}

export interface ParsedRelease {
  readonly title: string;
  readonly resolution: string | null;
  readonly source: string | null;
  readonly codec: string | null;
  readonly hdr: string | null;
  readonly language: string | null;
  readonly releaseGroup: string | null;
  readonly season: number | null;
  readonly episode: number | null;
  readonly year: number | null;
  readonly proper: boolean;
  readonly repack: boolean;
}

export interface QualityProfile {
  readonly id: number;
  readonly name: string;
  readonly mediaType: MediaType;
  readonly qualities: readonly Quality[];
  readonly codecPreference: readonly string[];
  readonly hdrPreference: readonly string[];
  readonly languages: readonly string[];
  // Index into qualities at which the cutoff sits.
  readonly cutoff: number;
  readonly createdAt: string;
}

export interface CreateQualityProfileInput {
  readonly name: string;
  readonly mediaType: MediaType;
  readonly qualities: readonly Quality[];
  readonly codecPreference: readonly string[];
  readonly hdrPreference: readonly string[];
  readonly languages: readonly string[];
  readonly cutoff: number;
}

export interface UpdateQualityProfileInput {
  readonly name?: string;
  readonly qualities?: readonly Quality[];
  readonly codecPreference?: readonly string[];
  readonly hdrPreference?: readonly string[];
  readonly languages?: readonly string[];
  readonly cutoff?: number;
}

export interface RankedRelease {
  readonly release: Release;
  readonly parsed: ParsedRelease;
  readonly quality: Quality | null;
  readonly qualityIndex: number | null;
  readonly meetsCutoff: boolean;
  readonly accepted: boolean;
  readonly reason: string | null;
}

export interface RankingOptions {
  readonly profile: QualityProfile;
  readonly blocklistedTitles: Set<string>;
  readonly indexerPriority: (indexer: string) => number;
  readonly now: () => Date;
}
