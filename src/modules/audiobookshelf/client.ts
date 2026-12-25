/** What went wrong with a request to Audiobookshelf, in words for the admin. */
export class AudiobookshelfError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "AudiobookshelfError";
  }
}

export interface AudiobookshelfLibrary {
  readonly id: string;
  readonly name: string;
  /** The folders of the library, as Audiobookshelf sees them. */
  readonly folders: readonly string[];
}

export interface AudiobookshelfItem {
  readonly id: string;
  /** As Audiobookshelf sees it. */
  readonly path: string;
  /** The path below the library folder. */
  readonly relPath: string;
}

export interface AudiobookshelfConnection {
  /** Without a slash at the end. */
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface AudiobookshelfClient {
  readonly version: () => Promise<string>;
  /** Whether the key's user is an admin, which a scan needs. */
  readonly mayScan: () => Promise<boolean>;
  /** The book libraries; podcast libraries are left out. */
  readonly libraries: () => Promise<readonly AudiobookshelfLibrary[]>;
  /** Starts a scan without waiting for its end. False when the key may not ask for one. */
  readonly scan: (libraryId: string) => Promise<boolean>;
  /** The items of a library whose files are still there. */
  readonly items: (libraryId: string) => Promise<readonly AudiobookshelfItem[]>;
}

const REQUEST_TIMEOUT_MS = 15_000;

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function notAudiobookshelf(): AudiobookshelfError {
  return new AudiobookshelfError("The answer from that address is not Audiobookshelf's.");
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw notAudiobookshelf();
  }
  return value;
}

function toLibrary(value: unknown): AudiobookshelfLibrary[] {
  const { id, name, mediaType, folders } = fields(value);
  if (typeof id !== "string" || id === "" || mediaType !== "book") {
    return [];
  }
  return [
    {
      id,
      name: typeof name === "string" ? name : id,
      folders: (Array.isArray(folders) ? folders : []).flatMap((folder) => {
        const { fullPath } = fields(folder);
        return typeof fullPath === "string" ? [fullPath] : [];
      }),
    },
  ];
}

function toItem(value: unknown): AudiobookshelfItem[] {
  const { id, path, relPath, isMissing } = fields(value);
  return typeof id === "string" &&
    typeof path === "string" &&
    typeof relPath === "string" &&
    isMissing !== true
    ? [{ id, path, relPath }]
    : [];
}

function refusal({ status }: Response): AudiobookshelfError {
  if (status === 401 || status === 403) {
    return new AudiobookshelfError("Audiobookshelf did not accept the API key.");
  }
  if (status >= 300 && status < 400) {
    return new AudiobookshelfError(
      "The address leads to another one. Enter Audiobookshelf's own address.",
    );
  }
  return new AudiobookshelfError(`Audiobookshelf answered with HTTP ${String(status)}.`);
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw notAudiobookshelf();
  }
}

/** `signal` ends the requests that are still running. */
export function createAudiobookshelfClient(
  { baseUrl, apiKey }: AudiobookshelfConnection,
  signal?: AbortSignal,
): AudiobookshelfClient {
  async function request(method: "GET" | "POST", path: string): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      return await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        // The key must not follow a redirect to another host.
        redirect: "manual",
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
    } catch {
      throw new AudiobookshelfError("Audiobookshelf could not be reached at that address.");
    }
  }

  async function send(method: "GET" | "POST", path: string): Promise<Response> {
    const response = await request(method, path);
    if (!response.ok) {
      await response.body?.cancel();
      throw refusal(response);
    }
    return response;
  }

  return {
    async version(): Promise<string> {
      const response = await send("GET", "/status");
      const { app, serverVersion } = fields(await json(response));
      if (app !== "audiobookshelf" || typeof serverVersion !== "string") {
        throw notAudiobookshelf();
      }
      return serverVersion;
    },

    async mayScan(): Promise<boolean> {
      const response = await send("POST", "/api/authorize");
      const { type } = fields(fields(await json(response))["user"]);
      return type === "root" || type === "admin";
    },

    async libraries(): Promise<readonly AudiobookshelfLibrary[]> {
      const response = await send("GET", "/api/libraries");
      return list(fields(await json(response))["libraries"]).flatMap((entry) => toLibrary(entry));
    },

    async scan(libraryId): Promise<boolean> {
      const response = await request(
        "POST",
        `/api/libraries/${encodeURIComponent(libraryId)}/scan`,
      );
      await response.body?.cancel();
      if (response.status === 403) {
        return false;
      }
      if (!response.ok) {
        throw refusal(response);
      }
      return true;
    },

    async items(libraryId): Promise<readonly AudiobookshelfItem[]> {
      const query = "minified=1&limit=0";
      const response = await send(
        "GET",
        `/api/libraries/${encodeURIComponent(libraryId)}/items?${query}`,
      );
      return list(fields(await json(response))["results"]).flatMap((entry) => toItem(entry));
    },
  };
}
