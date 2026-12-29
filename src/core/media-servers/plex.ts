import { createMediaServerHttp, fields } from "./http";
import { MediaServerError } from "./types";
import type { MediaServerAdapter, MediaServerLibrary, MediaServerSignIn } from "./types";

const ACCOUNT_URL = "https://plex.tv";
const SIGN_IN_PAGE = "https://app.plex.tv/auth";
/** As the user sees it in Plex under Authorized Devices. */
const PRODUCT = "Cevarr";
const REQUEST_TIMEOUT_MS = 15_000;

function toLibrary(value: unknown): MediaServerLibrary[] {
  const { key: id, title: name, Location: locations } = fields(value);
  if (typeof id !== "string" || id === "") {
    return [];
  }
  return [
    {
      id,
      name: typeof name === "string" ? name : id,
      folders: (Array.isArray(locations) ? locations : []).flatMap((location) => {
        const { path } = fields(location);
        return typeof path === "string" ? [path] : [];
      }),
    },
  ];
}

/**
 * Sign-in with a PIN, which gives a token without an end date. The other way Plex
 * offers has tokens of seven days, and would need plex.tv every week.
 */
function plexSignIn(accountUrl: string): MediaServerSignIn {
  async function ask(
    method: "GET" | "POST",
    path: string,
    clientId: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    let response: Response;
    try {
      response = await fetch(`${accountUrl}/api/v2/${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "X-Plex-Product": PRODUCT,
          "X-Plex-Client-Identifier": clientId,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new MediaServerError("plex.tv could not be reached.");
    }
    if (response.status === 404) {
      throw new MediaServerError("The sign-in has expired. Start it again.");
    }
    if (!response.ok) {
      throw new MediaServerError(`plex.tv answered with HTTP ${String(response.status)}.`);
    }
    try {
      return fields(await response.json());
    } catch {
      throw new MediaServerError("plex.tv gave an answer that cannot be read.");
    }
  }

  return {
    async start(clientId, returnTo): Promise<{ id: string; page: string }> {
      const { id, code } = await ask("POST", "pins?strong=true", clientId);
      if (typeof id !== "number" || typeof code !== "string") {
        throw new MediaServerError("plex.tv gave an answer that cannot be read.");
      }
      const query = new URLSearchParams({
        clientID: clientId,
        code,
        forwardUrl: returnTo,
        "context[device][product]": PRODUCT,
      });
      return { id: String(id), page: `${SIGN_IN_PAGE}#?${query.toString()}` };
    },
    async finish(clientId, id): Promise<string | null> {
      const { authToken } = await ask("GET", `pins/${encodeURIComponent(id)}`, clientId);
      return typeof authToken === "string" && authToken !== "" ? authToken : null;
    },
  };
}

export function plexAdapter(accountUrl: string): MediaServerAdapter {
  return {
    id: "plex",
    name: "Plex",
    libraryWord: "libraries",
    files: "a video, a track or a subtitle",
    exampleAddress: "http://plex:32400",
    keyName: "sign-in",
    keyHint:
      "Use the account that owns the server. Plex lists Cevarr under Authorized Devices, where you can end its access.",
    isApiKey: (value) => /^[\w.-]+$/u.test(value),
    unknownFiles: "all",
    readsSubtitles: true,
    signIn: plexSignIn(accountUrl),
    connect({ baseUrl, apiKey }, signal) {
      const http = createMediaServerHttp({
        name: "Plex",
        keyName: "sign-in",
        baseUrl,
        authorization: { "X-Plex-Token": apiKey },
        signal,
      });

      async function container(path: string): Promise<Readonly<Record<string, unknown>>> {
        const { MediaContainer: found } = fields(await http.json(path));
        if (found === undefined) {
          throw http.foreign();
        }
        return fields(found);
      }

      return {
        async version(): Promise<string> {
          const { version } = await container("/identity");
          if (typeof version !== "string") {
            throw http.foreign();
          }
          return version.split("-", 1)[0] ?? version;
        },
        async libraries(): Promise<readonly MediaServerLibrary[]> {
          const { Directory: directories } = await container("/library/sections");
          // Left out while there are none.
          return (Array.isArray(directories) ? directories : []).flatMap((entry) =>
            toLibrary(entry),
          );
        },
        /** Finds new, changed and removed files, also when the folder itself is gone. */
        async scan(libraryId, folders): Promise<boolean> {
          const path = `/library/sections/${encodeURIComponent(libraryId)}/refresh`;
          const queries =
            folders.length === 0
              ? [""]
              : folders.map((folder) => `?path=${encodeURIComponent(folder)}`);
          for (const query of queries) {
            // eslint-disable-next-line eslint/no-await-in-loop -- the first refusal ends the round
            const response = await http.send("GET", `${path}${query}`);
            // eslint-disable-next-line eslint/no-await-in-loop -- as above
            await response.body?.cancel();
          }
          return true;
        },
      };
    },
  };
}

export const plex = plexAdapter(ACCOUNT_URL);
