import type { SettingsService } from "../settings";
import { createMediaServerHttp, fields } from "./http";
import type { MediaServerHttp } from "./http";
import { jellyfin } from "./jellyfin";
import { isSwitchedOff, savedConnection } from "./settings";
import { MediaServerError } from "./types";

const TIMEOUT_MS = 10_000;
/** What Jellyfin shows for a sign-in that comes from Cevarr. */
const CLIENT = 'MediaBrowser Client="Cevarr", Device="Cevarr", DeviceId="cevarr", Version="1"';

export interface JellyfinUser {
  readonly id: string;
  readonly name: string;
}

/** The accounts of the connected Jellyfin. The requests reject with a MediaServerError. */
export interface JellyfinUsers {
  /** Whether Jellyfin is connected and switched on. */
  readonly isOn: () => boolean;
  /** Everyone who may sign in there. */
  readonly list: () => Promise<readonly JellyfinUser[]>;
  /** Null when the user is gone or may not sign in. */
  readonly byId: (id: string) => Promise<JellyfinUser | null>;
  /** Has Jellyfin check the password, which goes nowhere else. */
  readonly accepts: (id: string, password: string) => Promise<boolean>;
}

function withToken(token: string): string {
  return `MediaBrowser Token=${JSON.stringify(token)}`;
}

function toUser(value: unknown): JellyfinUser[] {
  const { Id: id, Name: name, Policy: policy } = fields(value);
  return typeof id === "string" && id !== "" && typeof name === "string" && fields(policy).IsDisabled !== true
    ? [{ id, name }]
    : [];
}

export function createJellyfinUsers(settings: SettingsService): JellyfinUsers {
  function connection(): ReturnType<typeof savedConnection> {
    return isSwitchedOff(settings, jellyfin.id) ? null : savedConnection(settings, jellyfin.id);
  }

  function connect(headersFor: (apiKey: string) => string): MediaServerHttp {
    const target = connection();
    if (target === null) {
      throw new MediaServerError("Jellyfin is off or not set up.");
    }
    return createMediaServerHttp({
      name: jellyfin.name,
      baseUrl: target.baseUrl,
      authorization: { Authorization: headersFor(target.apiKey) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async function byId(id: string): Promise<JellyfinUser | null> {
    const http = connect(withToken);
    const response = await http.request("GET", `/Users/${encodeURIComponent(id)}`);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 400 || response.status === 404) {
        return null;
      }
      throw http.refusal(response);
    }
    const user: unknown = await response.json().catch(() => null);
    if (typeof fields(user).Id !== "string") {
      throw http.foreign();
    }
    return toUser(user)[0] ?? null;
  }

  /** The check opens a session there, which nobody needs. */
  async function endSession(token: string): Promise<void> {
    try {
      const response = await connect(() => withToken(token)).request("POST", "/Sessions/Logout");
      await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof MediaServerError)) {
        throw error;
      }
    }
  }

  return {
    isOn: () => connection() !== null,

    async list(): Promise<readonly JellyfinUser[]> {
      const http = connect(withToken);
      const users = await http.json("/Users");
      if (!Array.isArray(users)) {
        throw http.foreign();
      }
      return users.flatMap((user) => toUser(user)).toSorted((one, other) => one.name.localeCompare(other.name));
    },

    byId,

    async accepts(id, password): Promise<boolean> {
      // Jellyfin lets a user without a password in with an empty one.
      if (password === "") {
        return false;
      }
      // By the present name: it can have changed there since the member was added.
      const user = await byId(id);
      if (user === null) {
        return false;
      }
      const http = connect(() => CLIENT);
      const response = await http.post("/Users/AuthenticateByName", { Username: user.name, Pw: password });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          return false;
        }
        throw http.refusal(response);
      }
      const { User: signedIn, AccessToken: token } = fields(await response.json().catch(() => null));
      if (typeof token !== "string") {
        throw http.foreign();
      }
      await endSession(token);
      return fields(signedIn).Id === user.id;
    },
  };
}
