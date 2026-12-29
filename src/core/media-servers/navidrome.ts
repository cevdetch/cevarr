import { createMediaServerHttp, fields } from "./http";
import { MediaServerError } from "./types";
import type { MediaServerAdapter, MediaServerLibrary } from "./types";

/** Subsonic's error codes; they come with HTTP 200. */
const KEY_REFUSED: ReadonlySet<unknown> = new Set<unknown>([40, 41, 42, 43, 44]);
const NOT_ALLOWED = 50;

/** How long to wait for a scan that is running already, before a later try. */
const BUSY_CHECKS = 10;
const BUSY_CHECK_MS = 1000;

function toLibrary(value: unknown): MediaServerLibrary[] {
  const { id, name } = fields(value);
  return typeof id === "number"
    ? [{ id: String(id), name: typeof name === "string" ? name : String(id), folders: [] }]
    : [];
}

/** The answer, when it is not a failure. */
function check(answer: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (answer.status === "ok") {
    return answer;
  }
  const { code, message } = fields(answer.error);
  throw new MediaServerError(
    KEY_REFUSED.has(code)
      ? "Navidrome did not accept the API key."
      : `Navidrome answered: ${typeof message === "string" ? message : "failed"}.`,
  );
}

export const navidrome: MediaServerAdapter = {
  id: "navidrome",
  name: "Navidrome",
  libraryWord: "libraries",
  files: "a track",
  exampleAddress: "http://navidrome:4533",
  keyName: "API key",
  keyHint: "Create one in Navidrome's user menu under Players & API keys, as an admin.",
  isApiKey: (value) => /^[\w-]+$/u.test(value),
  // It does not tell where its libraries are.
  unknownFiles: "all",
  readsSubtitles: false,
  connect({ baseUrl, apiKey }, signal) {
    const http = createMediaServerHttp({ name: "Navidrome", baseUrl, signal });
    let scanned: Promise<boolean> | null = null;

    /** The answer, also one that says it failed. */
    async function ask(
      endpoint: string,
      parameters: Readonly<Record<string, string>> = {},
    ): Promise<Readonly<Record<string, unknown>>> {
      const form = { ...parameters, apiKey, v: "1.16.1", c: "Cevarr", f: "json" };
      const answer = fields(
        fields(await http.submit(`/rest/${endpoint}`, form))["subsonic-response"],
      );
      if (answer.type !== "navidrome") {
        throw http.foreign();
      }
      return answer;
    }

    async function isScanning(): Promise<boolean> {
      const { scanStatus } = check(await ask("getScanStatus"));
      return fields(scanStatus).scanning === true;
    }

    /** Navidrome drops a request that comes during a scan, and says nothing of it. */
    async function untilIdle(): Promise<void> {
      for (let checks = 1; checks <= BUSY_CHECKS; checks += 1) {
        // eslint-disable-next-line eslint/no-await-in-loop -- one look after the other
        if (!(await isScanning())) {
          return;
        }
        // eslint-disable-next-line eslint/no-await-in-loop -- the pause between two looks
        await Bun.sleep(BUSY_CHECK_MS);
      }
      throw new MediaServerError("Navidrome is still busy with another scan.");
    }

    async function startScan(): Promise<boolean> {
      await untilIdle();
      const answer = await ask("startScan");
      if (fields(answer.error).code === NOT_ALLOWED) {
        return false;
      }
      check(answer);
      return true;
    }

    return {
      async version(): Promise<string> {
        const { serverVersion } = check(await ask("ping"));
        if (typeof serverVersion !== "string") {
          throw http.foreign();
        }
        // The commit follows in brackets.
        return serverVersion.replace(/ .*$/u, "");
      },
      /** Only admins may. */
      async mayScan(): Promise<boolean> {
        const { username } = fields(check(await ask("tokenInfo")).tokenInfo);
        if (typeof username !== "string") {
          throw http.foreign();
        }
        return fields(check(await ask("getUser", { username })).user).adminRole === true;
      },
      async libraries(): Promise<readonly MediaServerLibrary[]> {
        const { musicFolder } = fields(check(await ask("getMusicFolders")).musicFolders);
        return Array.isArray(musicFolder) ? musicFolder.flatMap((entry) => toLibrary(entry)) : [];
      },
      /** One scan reads what changed in every library, so a round asks only once. */
      async scan(): Promise<boolean> {
        scanned ??= startScan();
        const started = await scanned;
        return started;
      },
    };
  },
};
