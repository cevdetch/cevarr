import { createMediaServerHttp } from "./http";
import { createJellyfinWatched } from "./jellyfin-watched";
import { mediaBrowserAdapter } from "./media-browser";
import type { MediaServerAdapter } from "./types";

const base = mediaBrowserAdapter({
  id: "jellyfin",
  name: "Jellyfin",
  exampleAddress: "http://jellyfin:8096",
  keyHint: "Create one in Jellyfin under Dashboard → API Keys.",
  authorization: (apiKey) => ({ Authorization: `MediaBrowser Token=${JSON.stringify(apiKey)}` }),
});

export const jellyfin: MediaServerAdapter = {
  ...base,
  supportsWatched: true,
  connect(connection, signal) {
    const client = base.connect(connection, signal);
    const http = createMediaServerHttp({
      name: base.name,
      baseUrl: connection.baseUrl,
      authorization: { Authorization: `MediaBrowser Token=${JSON.stringify(connection.apiKey)}` },
      signal,
    });
    return {
      ...client,
      watched: createJellyfinWatched(http, client.libraries),
    };
  },
};
