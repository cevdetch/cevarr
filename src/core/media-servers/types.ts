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

/** The requests to one server at one address. They reject with a MediaServerError. */
export interface MediaServerClient {
  readonly libraries: () => Promise<readonly MediaServerLibrary[]>;
  /** Asks for a scan without waiting for its end. False when the key may not ask for one. */
  readonly scan: (libraryId: string) => Promise<boolean>;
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
}

/** What sets one kind of media server apart; everything else is shared. */
export interface MediaServerAdapter {
  readonly id: string;
  readonly name: string;
  /** What the admin reads after saving the connection. */
  readonly messages: {
    /** The address or the key is empty. */
    readonly incomplete: string;
    readonly connected: (version: string | null, libraryNames: readonly string[]) => string;
    readonly notConnected: (reason: string) => string;
  };
  /**
   * What to scan for a file that is in none of its libraries: all of them, as the
   * server may see it under another path, or none, as it may be of another kind.
   */
  readonly unknownFiles: "all" | "none";
  /** Whether it shows subtitle files, and so has to hear of them. */
  readonly readsSubtitles: boolean;
  /** `signal` ends the requests that are still running. */
  readonly connect: (connection: MediaServerConnection, signal: AbortSignal) => MediaServerClient;
}
