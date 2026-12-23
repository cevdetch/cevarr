import type { Logger } from "../../core/logging";
import type { SubtitleCandidate } from "./types";

export interface OpenSubtitlesCredentials {
  readonly username: string;
  readonly password: string;
  readonly apiKey: string;
}

export interface SubtitleSearchRequest {
  /**
   * The TMDB id of the movie, or of the series for an episode. Null searches by
   * the file hash alone.
   */
  readonly tmdbId: number | string | null;
  /** Null for a movie. */
  readonly episode: { readonly season: number; readonly episode: number } | null;
  readonly languages: readonly string[];
  readonly moviehash: string | null;
}

export interface SubtitleDownload {
  readonly bytes: Uint8Array;
  /** Downloads left in the account's quota, when the provider says. */
  readonly remaining: number | null;
  /** When the quota resets, in epoch milliseconds. */
  readonly resetAt: number | null;
}

/** What the rest of the module needs from a subtitle provider. */
export interface SubtitleProvider {
  readonly search: (request: SubtitleSearchRequest) => Promise<SubtitleCandidate[]>;
  /** `sending` is called as the request that counts against the quota goes out. */
  readonly download: (fileId: string, sending?: () => void) => Promise<SubtitleDownload>;
}

export type SubtitleProviderErrorKind =
  | "notConfigured"
  | "credentials"
  | "quota"
  | "rateLimited"
  | "unavailable"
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

/** `remaining` is the last known number of downloads left. */
export type OpenSubtitlesState =
  | { readonly status: "ready"; readonly remaining: number | null }
  | { readonly status: "notConfigured"; readonly remaining: number | null }
  | {
      readonly status: "parked";
      /** `quota` and `linkHost` hold back downloads only; every other kind holds back all requests. */
      readonly kind: "credentials" | "quota" | "linkHost" | "rateLimited" | "unavailable";
      readonly reason: string;
      /** Epoch milliseconds; null until the account settings change. */
      readonly until: number | null;
      readonly remaining: number | null;
    };

export interface OpenSubtitlesClient extends SubtitleProvider {
  /** Logs in with the current credentials; rejects with a SubtitleProviderError. */
  readonly testLogin: () => Promise<void>;
  readonly state: () => OpenSubtitlesState;
}

export interface OpenSubtitlesClientOptions {
  /** Read on every call, so a settings change takes effect at once. */
  readonly credentials: () => OpenSubtitlesCredentials;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: typeof globalThis.fetch;
  readonly baseUrl?: string;
  /** Addresses of a download host, checked before the file is fetched. */
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  /** For tests with a local server: also fetch download links from loopback, over http. */
  readonly allowLoopbackDownloads?: boolean;
}
