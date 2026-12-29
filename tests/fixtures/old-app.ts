import { expect } from "bun:test";
import type { LibraryApp } from "./library-app";

export const OLD_APP_KEY = "test-key";

export interface FakeOldApp {
  readonly address: string;
  /** Paths asked, in order. */
  readonly asked: string[];
  /** Requests that would change something. */
  readonly changes: string[];
  /** The name in the status. */
  appName: string;
  /** Leads every request to this address. */
  redirect?: string;
  /** Answers the lists with an error. */
  broken?: boolean;
  readonly stop: () => Promise<void>;
}

const PROFILES = [
  {
    id: 1,
    name: "Any",
    items: [
      { allowed: true, quality: { id: 4, name: "HDTV-720p" }, items: [] },
      { allowed: false, quality: { id: 1, name: "SDTV" }, items: [] },
    ],
  },
  {
    id: 6,
    name: "Best films",
    items: [
      {
        allowed: true,
        name: "WEB 2160p",
        items: [
          { allowed: true, quality: { id: 18, name: "WEBDL-2160p" } },
          { allowed: true, quality: { id: 17, name: "WEBRip-2160p" } },
        ],
      },
      { allowed: true, quality: { id: 19, name: "Bluray-2160p" }, items: [] },
    ],
  },
];

/** Answers as Radarr 5, Sonarr 4 and Lidarr 3 do; `answers` has the lists by their path. */
export function startOldApp(
  appName: string,
  answers: Readonly<Record<string, (query: URLSearchParams) => unknown>>,
  version: "v1" | "v3" = "v3",
): FakeOldApp {
  const world: Omit<FakeOldApp, "address" | "stop"> = { asked: [], changes: [], appName };
  const lists: typeof answers = { qualityprofile: () => PROFILES, ...answers };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request): Response => {
      const { pathname, searchParams } = new URL(request.url);
      world.asked.push(pathname);
      if (request.method !== "GET") {
        world.changes.push(pathname);
      }
      if (world.redirect !== undefined) {
        return Response.redirect(world.redirect, 302);
      }
      if (request.headers.get("x-api-key") !== OLD_APP_KEY) {
        return new Response(null, { status: 401 });
      }
      if (pathname === `/api/${version}/system/status`) {
        return Response.json({ appName: world.appName, version: "5.27.0" });
      }
      const list = new Map(Object.entries(lists)).get(pathname.replace(`/api/${version}/`, ""));
      if (list === undefined) {
        return new Response(null, { status: 404 });
      }
      return world.broken === true ? new Response(null, { status: 500 }) : Response.json(list(searchParams));
    },
  });
  return Object.assign(world, {
    address: `http://127.0.0.1:${String(server.port)}`,
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  });
}

export interface ImportInApp {
  readonly connect: (address?: string, apiKey?: string) => Promise<Response>;
  /** The page once nothing runs any more. */
  readonly settled: () => Promise<string>;
  /** Connects and returns the preview. */
  readonly preview: () => Promise<string>;
  /** Imports with what the preview suggests, or with these choices, and returns the report. */
  readonly run: (...choices: readonly (readonly [string, string])[]) => Promise<string>;
}

/** Imports from an old app through the pages. */
export function importInApp(app: LibraryApp, id: string, old: FakeOldApp): ImportInApp {
  async function connect(address = old.address, apiKey = OLD_APP_KEY): Promise<Response> {
    const response = await app.post("/import/connect", [
      ["app", id],
      ["address", address],
      ["apiKey", apiKey],
    ]);
    return response;
  }

  async function settled(): Promise<string> {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- looks until the import rests
      const { html } = await app.get("/import");
      if (!html.includes("data-scan-running")) {
        return html;
      }
      // eslint-disable-next-line no-await-in-loop -- as above
      await Bun.sleep(2);
    }
  }

  return {
    connect,
    settled,
    preview: async (): Promise<string> => {
      const response = await connect();
      expect(response.status).toBe(303);
      return settled();
    },
    run: async (...choices): Promise<string> => {
      const { html } = await app.get("/import");
      const chosen = [...html.matchAll(/<select[^>]* name="(?<name>[^"]+)"[^>]*>(?<options>.*?)<\/select>/gsu)].map(
        ({ groups }): [string, string] => [
          groups?.name ?? "",
          /value="(?<value>\d*)" selected/u.exec(groups?.options ?? "")?.groups?.value ?? "",
        ],
      );
      const response = await app.post("/import/run", [...new Map([...chosen, ...choices])]);
      expect(response.status).toBe(303);
      return settled();
    },
  };
}
