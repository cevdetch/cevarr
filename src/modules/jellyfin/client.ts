/** What went wrong with a request to Jellyfin, in words for the admin. */
export class JellyfinError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "JellyfinError";
  }
}

export interface JellyfinLibrary {
  readonly id: string;
  readonly name: string;
  /** The folders of the library, as Jellyfin sees them. */
  readonly locations: readonly string[];
}

export interface JellyfinConnection {
  /** Without a slash at the end. */
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface JellyfinClient {
  readonly libraries: () => Promise<readonly JellyfinLibrary[]>;
  /** Queues a look for new, changed and removed files; it does not wait for the end. */
  readonly refresh: (libraryId: string) => Promise<void>;
}

const REQUEST_TIMEOUT_MS = 15_000;

function toLibrary(value: unknown): JellyfinLibrary[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const {
    ItemId: id,
    Name: name,
    Locations: locations,
  } = value as Partial<Record<"ItemId" | "Name" | "Locations", unknown>>;
  if (typeof id !== "string" || id === "") {
    return [];
  }
  return [
    {
      id,
      name: typeof name === "string" ? name : id,
      locations: Array.isArray(locations)
        ? locations.filter((location): location is string => typeof location === "string")
        : [],
    },
  ];
}

function refusal({ status }: Response): JellyfinError {
  if (status === 401 || status === 403) {
    return new JellyfinError("Jellyfin did not accept the API key.");
  }
  if (status >= 300 && status < 400) {
    return new JellyfinError("The address leads to another one. Enter Jellyfin's own address.");
  }
  return new JellyfinError(`Jellyfin answered with HTTP ${String(status)}.`);
}

export function createJellyfinClient({ baseUrl, apiKey }: JellyfinConnection): JellyfinClient {
  const authorization = `MediaBrowser Token=${JSON.stringify(apiKey)}`;

  async function send(method: "GET" | "POST", path: string): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: authorization, Accept: "application/json" },
        // The key must not follow a redirect to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new JellyfinError("Jellyfin could not be reached at that address.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw refusal(response);
    }
    return response;
  }

  return {
    async libraries(): Promise<readonly JellyfinLibrary[]> {
      const response = await send("GET", "/Library/VirtualFolders");
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!Array.isArray(body)) {
        throw new JellyfinError("The answer from that address is not Jellyfin's.");
      }
      return body.flatMap((entry) => toLibrary(entry));
    },

    async refresh(libraryId): Promise<void> {
      const query = "Recursive=true&metadataRefreshMode=Default&imageRefreshMode=Default";
      const response = await send(
        "POST",
        `/Items/${encodeURIComponent(libraryId)}/Refresh?${query}`,
      );
      await response.body?.cancel();
    },
  };
}
