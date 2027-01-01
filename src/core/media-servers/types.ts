/** What went wrong with a request to a media server, in words for the admin. */
export class MediaServerError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MediaServerError";
  }
}

export interface MediaServerConnection {
  /** Without a slash at the end. */
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface MediaServerLibrary {
  readonly id: string;
  readonly name: string;
  /** The folders of the library, as the server sees them. */
  readonly folders: readonly string[];
}

export interface MediaServerItem {
  readonly id: string;
  /** As the server sees it. */
  readonly path: string;
  /** The path below the library folder. */
  readonly relPath: string;
}

export interface WatchedAccount {
  readonly id: string;
  readonly name: string;
}

export interface WatchedMediaItem {
  /** File path as the server sees it, without a trailing slash. */
  readonly path: string;
  /** Path below the server's library folder, or null when outside its known folders. */
  readonly relPath: string | null;
  /** Null when the server omitted UserData.Played for this item. */
  readonly played: boolean | null;
  /** True when the account has an active resume point on this file. */
  readonly inProgress: boolean;
  /** ISO-8601 timestamp when last played, or null when absent or unreadable. */
  readonly lastPlayedAt: string | null;
}

/** Optional capability for reading watched state from a media server. */
export interface MediaServerWatched {
  /** Non-disabled accounts the admin can choose from. */
  readonly accounts: () => Promise<readonly WatchedAccount[]>;
  /** Video items with playback state for one account. */
  readonly itemsForAccount: (accountId: string) => Promise<readonly WatchedMediaItem[]>;
}

/** The requests to one server at one address. They reject with a MediaServerError. */
export interface MediaServerClient {
  readonly libraries: () => Promise<readonly MediaServerLibrary[]>;
  /**
   * Asks for a scan without waiting for its end. False when the key may not ask for one.
   * `folders` are the ones with changes, for a server that can scan less than a whole
   * library; empty means all of it.
   */
  readonly scan: (libraryId: string, folders: readonly string[]) => Promise<boolean>;
  /** Absent when the server does not tell. */
  readonly version?: () => Promise<string>;
  /** Whether the key may ask for a scan; absent when every key may. */
  readonly mayScan?: () => Promise<boolean>;
  /** Absent when Cevarr does not link to the server's items. */
  readonly itemPages?: {
    /** The items of all libraries whose files are still there. */
    readonly items: () => Promise<readonly MediaServerItem[]>;
    readonly address: (itemId: string) => string;
  };
  /** Absent when Cevarr does not read watched state from this server. */
  readonly watched?: MediaServerWatched;
}

/** Getting a key from the account of the admin instead of having it typed in. */
export interface MediaServerSignIn {
  /** Begins a sign-in: its id, and the page to send the browser to, which leads back to `returnTo`. */
  readonly start: (clientId: string, returnTo: string) => Promise<{ readonly id: string; readonly page: string }>;
  /** The key; null while the admin has not agreed. */
  readonly finish: (clientId: string, id: string) => Promise<string | null>;
}

/** What sets one kind of media server apart; everything else is shared. */
export interface MediaServerAdapter {
  readonly id: string;
  readonly name: string;
  /** What its libraries are called in messages. */
  readonly libraryWord: "libraries" | "book libraries";
  /** Its address in the Docker network of compose.yaml. */
  readonly exampleAddress: string;
  /** What the key is called in messages. */
  readonly keyName: "API key" | "sign-in";
  /** Where the admin creates a key, or what to know about signing in. */
  readonly keyHint: string;
  /** Whether the text can be a key; anything else could break out of the header. */
  readonly isApiKey: (value: string) => boolean;
  /**
   * What to scan for a file that is in none of its libraries: all of them, as the
   * server may see it under another path, or none, as it may be of another kind.
   */
  readonly unknownFiles: "all" | "none";
  /** Whether it shows subtitle files, and so has to hear of them. */
  readonly readsSubtitles: boolean;
  /** Whether Cevarr can read watched state from this server. */
  readonly supportsWatched?: boolean;
  /** Present when the admin signs in instead of entering a key. */
  readonly signIn?: MediaServerSignIn;
  /** `signal` ends the requests that are still running. */
  readonly connect: (connection: MediaServerConnection, signal: AbortSignal) => MediaServerClient;
}
