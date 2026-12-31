import type { IndexerProtocol, Release } from "../indexers/types";
import type { LibraryModule } from "../libraries";
import type { AudioStanding } from "./audio-standing";
import type { ReleaseAudio } from "./release-audio";
import type { SizeLimit } from "./size-limits";

export type MediaType = LibraryModule;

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
  /** The language custom formats look at: the first one named, or "MULTI". */
  readonly language: string | null;
  readonly audio: ReleaseAudio;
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
  /** Release groups, best first. */
  readonly preferredGroups: readonly string[];
  /** Whether more than one audio language is better than one. */
  readonly preferDualAudio: boolean;
  /** Audio languages, best first; ones that are not listed are not taken. Empty takes any. */
  readonly languages: readonly string[];
  // Index into qualities at which the cutoff sits.
  readonly cutoff: number;
  // Stopgap delay in minutes per quality rung, aligned with qualities by
  // index; 0 means no per-rung delay (fall back to the global setting).
  readonly qualityDelays: readonly number[];
  /** Per quality, aligned with `qualities` by index. */
  readonly sizeLimits: readonly SizeLimit[];
  readonly createdAt: string;
  // Custom-format scores attached to this profile (empty when none assigned).
  readonly formatScores: readonly QualityProfileFormatScore[];
}

export type CustomFormatField =
  | "resolution"
  | "source"
  | "codec"
  | "hdr"
  | "language"
  /** What can be heard, by the name of the language or "Original". */
  | "audioLanguage"
  | "releaseGroup"
  | "proper"
  | "repack"
  | "title";

export type CustomFormatOperator = "is" | "isNot" | "contains" | "notContains" | "matches" | "notMatches";

export interface CustomFormatCondition {
  readonly field: CustomFormatField;
  readonly operator: CustomFormatOperator;
  readonly value: string;
  /** Of the optional conditions on one field, one is enough. */
  readonly optional?: boolean;
}

export interface CustomFormat {
  readonly id: number;
  readonly name: string;
  readonly conditions: readonly CustomFormatCondition[];
  readonly createdAt: string;
}

export interface CreateCustomFormatInput {
  readonly name: string;
  readonly conditions: readonly CustomFormatCondition[];
}

export interface QualityProfileFormatScore {
  readonly formatId: number;
  readonly name: string;
  readonly score: number;
  /** A release that matches is not taken. */
  readonly refuses?: boolean;
  readonly conditions: readonly CustomFormatCondition[];
}

export interface CreateQualityProfileInput {
  readonly name: string;
  readonly mediaType: MediaType;
  readonly qualities: readonly Quality[];
  readonly codecPreference: readonly string[];
  readonly hdrPreference: readonly string[];
  readonly preferredGroups?: readonly string[];
  readonly preferDualAudio?: boolean;
  readonly languages: readonly string[];
  readonly cutoff: number;
  readonly qualityDelays?: readonly number[];
  readonly sizeLimits?: readonly SizeLimit[];
}

export interface UpdateQualityProfileInput {
  readonly name?: string;
  readonly qualities?: readonly Quality[];
  readonly codecPreference?: readonly string[];
  readonly hdrPreference?: readonly string[];
  readonly preferredGroups?: readonly string[];
  readonly preferDualAudio?: boolean;
  readonly languages?: readonly string[];
  readonly cutoff?: number;
  readonly qualityDelays?: readonly number[];
  readonly sizeLimits?: readonly SizeLimit[];
}

export interface RankedRelease {
  readonly release: Release;
  readonly parsed: ParsedRelease;
  readonly quality: Quality | null;
  readonly qualityIndex: number | null;
  /** How well its audio languages fit the profile; null when none of them does. */
  readonly audio: AudioStanding | null;
  readonly meetsCutoff: boolean;
  readonly accepted: boolean;
  readonly reason: string | null;
  /**
   * What the reason is about, null without one. Only a refusal by the profile, or
   * of a name that may be another title, can be overridden in manual search.
   */
  readonly refusal: "profile" | "blocklisted" | "otherItem" | "unsureTitle" | null;
  // Sum of the profile's scores for every custom format this release matches.
  readonly customFormatScore: number;
  readonly matchedFormats: readonly string[];
}

export interface RankingOptions {
  readonly profile: QualityProfile;
  /** The original language of the item, null when unknown. */
  readonly originalLanguage: string | null;
  /** Minutes of what a release holds, null when unknown; sizes are not checked without it. */
  readonly minutesOf?: (title: string) => number | null;
  readonly blocklistedTitles: Set<string>;
  readonly blocklistedHashes?: ReadonlySet<string>;
  readonly indexerPriority: (release: Release) => number;
  /** Which of two releases of the same quality comes first, when one is a torrent and one is on usenet. */
  readonly preferredProtocol: IndexerProtocol;
  readonly now: () => Date;
}
