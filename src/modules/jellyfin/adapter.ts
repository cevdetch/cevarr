import { createMediaServerHttp, fields } from "../../core/media-servers/http";
import type { MediaServerAdapter, MediaServerLibrary } from "../../core/media-servers/types";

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

export const jellyfin: MediaServerAdapter = {
  id: "jellyfin",
  name: "Jellyfin",
  messages: {
    incomplete: "Saved. Jellyfin is not refreshed until both are set.",
    connected: (_version, names) =>
      names.length === 0
        ? "Connected, but Jellyfin has no libraries yet."
        : `Connected to Jellyfin. Libraries: ${names.join(", ")}.`,
    notConnected: (reason) => `Saved, but not connected. ${reason}`,
  },
  unknownFiles: "all",
  readsSubtitles: true,
  connect({ baseUrl, apiKey }, signal) {
    const http = createMediaServerHttp({
      name: "Jellyfin",
      baseUrl,
      authorization: { Authorization: `MediaBrowser Token=${JSON.stringify(apiKey)}` },
      signal,
    });
    return {
      async libraries(): Promise<readonly MediaServerLibrary[]> {
        const body = await http.json("/Library/VirtualFolders");
        if (!Array.isArray(body)) {
          throw http.foreign();
        }
        return body.flatMap((entry) => toLibrary(entry));
      },
      /** Looks for new, changed and removed files. */
      async scan(libraryId): Promise<boolean> {
        const query = "Recursive=true&metadataRefreshMode=Default&imageRefreshMode=Default";
        const path = `/Items/${encodeURIComponent(libraryId)}/Refresh?${query}`;
        const response = await http.send("POST", path);
        await response.body?.cancel();
        return true;
      },
    };
  },
};
