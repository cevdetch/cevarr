import { createMediaServerHttp, fields } from "../../core/media-servers/http";
import type {
  MediaServerAdapter,
  MediaServerItem,
  MediaServerLibrary,
} from "../../core/media-servers/types";

/** Only book libraries; podcast libraries are left out. */
function toLibrary(value: unknown): MediaServerLibrary[] {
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

function toItem(value: unknown): MediaServerItem[] {
  const { id, path, relPath, isMissing } = fields(value);
  return typeof id === "string" &&
    typeof path === "string" &&
    typeof relPath === "string" &&
    isMissing !== true
    ? [{ id, path, relPath }]
    : [];
}

export const audiobookshelf: MediaServerAdapter = {
  id: "audiobookshelf",
  name: "Audiobookshelf",
  messages: {
    incomplete: "Saved. Audiobookshelf is not asked until both are set.",
    connected(version, names): string {
      const found =
        names.length === 0
          ? "It has no book libraries yet."
          : `Book libraries: ${names.join(", ")}.`;
      return `Connected to Audiobookshelf ${version ?? ""}. ${found}`;
    },
    notConnected: (reason) => `Not connected. ${reason}`,
  },
  unknownFiles: "none",
  readsSubtitles: false,
  connect({ baseUrl, apiKey }, signal) {
    const http = createMediaServerHttp({
      name: "Audiobookshelf",
      baseUrl,
      authorization: { Authorization: `Bearer ${apiKey}` },
      signal,
    });

    function list(value: unknown): readonly unknown[] {
      if (!Array.isArray(value)) {
        throw http.foreign();
      }
      return value;
    }

    async function libraries(): Promise<readonly MediaServerLibrary[]> {
      const body = fields(await http.json("/api/libraries"));
      return list(body.libraries).flatMap((entry) => toLibrary(entry));
    }

    return {
      libraries,
      async version(): Promise<string> {
        const { app, serverVersion } = fields(await http.json("/status"));
        if (app !== "audiobookshelf" || typeof serverVersion !== "string") {
          throw http.foreign();
        }
        return serverVersion;
      },
      /** Only admins may. */
      async mayScan(): Promise<boolean> {
        const { type } = fields(fields(await http.json("/api/authorize", "POST")).user);
        return type === "root" || type === "admin";
      },
      async scan(libraryId): Promise<boolean> {
        const response = await http.request(
          "POST",
          `/api/libraries/${encodeURIComponent(libraryId)}/scan`,
        );
        await response.body?.cancel();
        if (response.status === 403) {
          return false;
        }
        if (!response.ok) {
          throw http.refusal(response);
        }
        return true;
      },
      itemPages: {
        async items(): Promise<readonly MediaServerItem[]> {
          const found = await libraries();
          const perLibrary = await Promise.all(
            found.map(async ({ id }) => {
              const body = await http.json(
                `/api/libraries/${encodeURIComponent(id)}/items?minified=1&limit=0`,
              );
              return list(fields(body).results);
            }),
          );
          return perLibrary.flat().flatMap((entry) => toItem(entry));
        },
        address: (itemId) => `${baseUrl}/item/${encodeURIComponent(itemId)}`,
      },
    };
  },
};
