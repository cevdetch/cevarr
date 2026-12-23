import type { SubtitleCandidate } from "./types";

export interface SubtitleSearchRequest {
  /**
   * The TMDB id of the movie, or of the series for an episode. Null when the
   * title has none.
   */
  readonly tmdbId: number | string | null;
  /** Null for a movie. */
  readonly episode: { readonly season: number; readonly episode: number } | null;
  readonly languages: readonly string[];
  readonly moviehash: string | null;
  readonly title?: string | null;
  readonly year?: number | null;
  readonly imdbId?: string | null;
  readonly tvdbId?: number | null;
}

export interface SubtitleDownload {
  readonly bytes: Uint8Array;
  /** Downloads left in the account's quota, when the provider says. */
  readonly remaining: number | null;
  /** When the quota resets, in epoch milliseconds. */
  readonly resetAt: number | null;
}

export type SubtitleProviderErrorKind =
  | "notConfigured"
  | "credentials"
  | "quota"
  | "rateLimited"
  | "unavailable"
  /** The source answered with a 403 or a challenge. */
  | "blocked"
  /** A download link leads to a host that is unsafe or cannot be reached. */
  | "linkHost"
  | "notFound"
  /** The provider handed out this file and it cannot be used. */
  | "refused"
  | "badResponse";

export class SubtitleProviderError extends Error {
  public readonly kind: SubtitleProviderErrorKind;

  public constructor(kind: SubtitleProviderErrorKind, message: string) {
    super(message);
    this.name = "SubtitleProviderError";
    this.kind = kind;
  }
}

/** Why a source holds back its requests, and until when. */
export interface Park {
  readonly kind: "credentials" | "quota" | "linkHost" | "rateLimited" | "unavailable" | "blocked";
  readonly reason: string;
  /** Epoch milliseconds; null until the account settings change. */
  readonly until: number | null;
}

/** `remaining` is the last known number of downloads left. */
export type ProviderState =
  | { readonly status: "ready"; readonly remaining: number | null }
  | { readonly status: "notConfigured"; readonly remaining: number | null }
  | ({ readonly status: "parked"; readonly remaining: number | null } & Park);

/** What the rest of the module needs from a subtitle source. */
export interface SubtitleProvider {
  readonly id: string;
  readonly name: string;
  /** Switched on and set up. */
  readonly enabled: () => boolean;
  readonly state: () => ProviderState;
  /** Null, without a request, when the source cannot serve this one. */
  readonly search: (request: SubtitleSearchRequest) => Promise<SubtitleCandidate[] | null>;
  /** `sending` is called as the request that counts against the quota goes out. */
  readonly download: (fileId: string, sending?: () => void) => Promise<SubtitleDownload>;
}
