import { createMediaServerHttp, fields } from "./http";
import { createMediaBrowserWatched } from "./media-browser-watched";
import type { MediaBrowserWatchedOptions } from "./media-browser-watched";
import type { MediaServerAdapter, MediaServerLibrary } from "./types";

function toLibrary(value: unknown): MediaServerLibrary[] {
  const { ItemId: id, Name: name, Locations: locations } = fields(value);
  if (typeof id !== "string" || id === "") {
    return [];
  }
  return [
    {
      id,
      name: typeof name === "string" ? name : id,
      folders: Array.isArray(locations)
        ? locations.filter((location): location is string => typeof location === "string")
        : [],
    },
  ];
}

/** Jellyfin and Emby both descend from Media Browser and still share these requests. */
export function mediaBrowserAdapter(
  own: Pick<MediaServerAdapter, "id" | "name" | "exampleAddress" | "keyHint"> & {
    /** The header that carries the key. */
    readonly authorization: (apiKey: string) => Readonly<Record<string, string>>;
    /** Watched-state endpoints for this server. */
    readonly watched: Pick<MediaBrowserWatchedOptions, "usersEndpoint" | "itemsPath">;
  },
): MediaServerAdapter {
  const { id, name, exampleAddress, keyHint, authorization, watched } = own;
  return {
    id,
    name,
    exampleAddress,
    keyName: "API key",
    keyHint,
    libraryWord: "libraries",
    isApiKey: (value) => /^[\w-]+$/u.test(value),
    unknownFiles: "all",
    readsSubtitles: true,
    supportsWatched: true,
    connect({ baseUrl, apiKey }, signal) {
      const http = createMediaServerHttp({
        name,
        baseUrl,
        authorization: authorization(apiKey),
        signal,
      });
      async function libraries(): Promise<readonly MediaServerLibrary[]> {
        const body = await http.json("/Library/VirtualFolders");
        if (!Array.isArray(body)) {
          throw http.foreign();
        }
        return body.flatMap((entry) => toLibrary(entry));
      }
      /** Looks for new, changed and removed files. */
      async function scan(libraryId: string): Promise<boolean> {
        const query = "Recursive=true&metadataRefreshMode=Default&imageRefreshMode=Default";
        const path = `/Items/${encodeURIComponent(libraryId)}/Refresh?${query}`;
        const response = await http.send("POST", path);
        await response.body?.cancel();
        return true;
      }
      return {
        libraries,
        scan,
        watched: createMediaBrowserWatched({
          serverName: name,
          http,
          libraries,
          ...watched,
        }),
      };
    },
  };
}
