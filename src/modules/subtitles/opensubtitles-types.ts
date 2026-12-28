import type { Logger } from "../../core/logging";
import type { ProviderState, SubtitleProvider } from "./provider";

export {
  SubtitleProviderError,
  type SubtitleDownload,
  type SubtitleProvider,
  type SubtitleSearchRequest,
} from "./provider";

export interface OpenSubtitlesCredentials {
  readonly username: string;
  readonly password: string;
}

/** `quota` and `linkHost` hold back downloads only; every other park holds back all requests. */
export type OpenSubtitlesState = ProviderState;

export interface OpenSubtitlesClient extends SubtitleProvider {
  /** Logs in with the current credentials; rejects with a SubtitleProviderError. */
  readonly testLogin: () => Promise<void>;
}

export interface OpenSubtitlesClientOptions {
  /** Read on every call, so a settings change takes effect at once. */
  readonly credentials: () => OpenSubtitlesCredentials;
  /** Names the application, not the user. */
  readonly apiKey: string;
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
