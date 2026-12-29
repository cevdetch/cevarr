import { fields } from "../../src/core/media-servers/http";
import { mediaServerKeys } from "../../src/core/media-servers/settings";
import type { SettingsService } from "../../src/core/settings";

const JELLYFIN_KEY = "test-key";

interface FakeUser {
  name: string;
  word: string;
  disabled: boolean;
}

export interface FakeJellyfin {
  /** By id. */
  readonly users: Map<string, FakeUser>;
  /** The passwords sent for a check, in order. */
  readonly checked: string[];
  /** Sessions that were opened and not ended. */
  readonly sessions: Set<string>;
  /** Answers everything with this status, when set. */
  status: number | null;
  readonly connect: (settings: SettingsService) => void;
  readonly stop: () => Promise<void>;
}

/** The part of Jellyfin that knows users, answering as version 12.4 does. */
export function startJellyfinUsers(): FakeJellyfin {
  const users = new Map<string, FakeUser>([
    ["a1", { name: "Sam", word: "sams-word", disabled: false }],
    ["b2", { name: "<b>Kim</b>", word: "kims-word", disabled: false }],
    ["c3", { name: "Gone", word: "gone-word", disabled: true }],
  ]);
  const checked: string[] = [];
  const sessions = new Set<string>();
  const shown = ([id, { name, disabled }]: readonly [string, FakeUser]): object => ({
    Id: id,
    Name: name,
    Policy: { IsDisabled: disabled },
  });

  async function authenticate(request: Request): Promise<Response> {
    const { Username: name, Pw: word } = fields(await request.json());
    checked.push(String(word));
    const found = [...users].find(([, user]) => user.name.toLowerCase() === String(name).toLowerCase());
    if (found === undefined || found[1].word !== word) {
      return new Response("Error processing request.", { status: 401 });
    }
    if (found[1].disabled) {
      return new Response("Error processing request.", { status: 403 });
    }
    const token = `session-${String(checked.length)}`;
    sessions.add(token);
    return Response.json({ User: shown(found), AccessToken: token });
  }

  const fake = { status: null as number | null };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      if (fake.status !== null) {
        return new Response("", { status: fake.status });
      }
      const { pathname } = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "";
      if (pathname === "/Users/AuthenticateByName") {
        const answer = await authenticate(request);
        return authorization.includes('DeviceId="') ? answer : new Response("", { status: 400 });
      }
      // The header has one quoted value: the key, or what a sign-in returned.
      const sent = authorization.split('"')[1] ?? "";
      if (pathname === "/Sessions/Logout") {
        return new Response(null, { status: sessions.delete(sent) ? 204 : 401 });
      }
      if (sent !== JELLYFIN_KEY) {
        return new Response("", { status: 401 });
      }
      if (pathname === "/Users") {
        return Response.json([...users].map((entry) => shown(entry)));
      }
      const id = pathname.replace("/Users/", "");
      const user = users.get(id);
      return user === undefined ? new Response("", { status: 404 }) : Response.json(shown([id, user]));
    },
  });

  return Object.assign(fake, {
    users,
    checked,
    sessions,
    connect(settings: SettingsService): void {
      const keys = mediaServerKeys("jellyfin");
      settings.set(keys.baseUrl, `http://127.0.0.1:${String(server.port)}`);
      settings.set(keys.apiKey, JELLYFIN_KEY);
      settings.set(keys.enabled, "true");
    },
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  });
}
