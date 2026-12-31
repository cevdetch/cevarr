/* eslint-disable import/max-dependencies -- boots the whole app */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLibraryRepository, createLogger, loadConfig, runMigrations } from "../../src/core";
import { createAuthService } from "../../src/core/auth/auth";
import { MEDIA_SERVER_SETTINGS, MEDIA_SERVERS, mediaServerKeys } from "../../src/core/media-servers/settings";
import { createSettingsService } from "../../src/core/settings";
import { createCevarrApp } from "../../src/create-app";
import type { CevarrApp } from "../../src/create-app";
import { ALL_MODULES } from "../../src/modules";
import { subtitlesModule } from "../../src/modules/subtitles";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const MODULE_IDS = ALL_MODULES.map(({ id }) => id);

/** The module that owns the pages below each first part of a path; others are the core's. */
const PAGE_OWNERS: ReadonlyMap<string, string> = new Map([
  ["movies", "movies"],
  ["tv", "tv"],
  ["anime", "anime"],
  ["music", "music"],
  ["books", "books"],
  ["ebooks", "books"],
  ["audiobooks", "books"],
  ["subtitles", "subtitles"],
]);

/** The modules that can import the library of another app. */
const IMPORTERS: ReadonlySet<string> = new Set(["movies", "tv", "anime", "music"]);

const MEDIA_SERVERS_OF: Readonly<Record<string, readonly string[]>> = {
  movies: ["jellyfin", "emby", "plex"],
  tv: ["jellyfin", "emby", "plex"],
  anime: ["jellyfin", "emby", "plex"],
  music: ["jellyfin", "emby", "plex", "navidrome"],
  books: ["audiobookshelf"],
  subtitles: [],
};

const INSTALL_GUIDE = readFileSync(path.join(import.meta.dir, "../../docs/install.md"), "utf8");
/** The ready lines of the guide's first table. */
const READY_LINES = [...INSTALL_GUIDE.matchAll(/^\| [^|]+ \| `(?<line>[a-z]+(?:,[a-z]+)+)` +\|$/gmu)].flatMap(
  ({ groups }) => groups?.line ?? [],
);

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface Booted {
  readonly cevarr: CevarrApp;
  readonly db: Database;
  readonly send: (url: string, form?: Readonly<Record<string, string>>) => Promise<Response>;
  /** Addresses asked for since before the start. */
  readonly requests: readonly string[];
}

/** Starts Cevarr as src/index.ts does, with every media server connected. */
function boot(env: Readonly<Record<string, string>>): Booted {
  const { db, directory, close } = createTestDatabase("cevarr-modules-off-");
  cleanups.push(close);
  // No modules, unless a variable names some.
  writeFileSync(path.join(directory, "cevarr.config.json"), JSON.stringify({ modules: [] }));
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, MEDIA_SERVER_SETTINGS);
  for (const { id } of MEDIA_SERVERS) {
    settings.set(mediaServerKeys(id).baseUrl, `http://${id}.test`);
    settings.set(mediaServerKeys(id).apiKey, "test-key");
  }

  const requests: string[] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      // eslint-disable-next-line eslint/require-await -- stands in for fetch
      async (input: string | URL | Request): Promise<Response> => {
        requests.push(input instanceof Request ? input.url : String(input));
        throw new Error("no network in this test");
      },
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    network.mockRestore();
  });

  const cevarr = createCevarrApp({
    config: loadConfig({ env: { ...env, CEVARR_DATA_DIR: directory }, moduleIds: MODULE_IDS }),
    logger: createLogger({ level: "error", sink: discardLogLine }),
    db,
    version: "0.0.0",
    publicDir: path.join(import.meta.dir, "../../public"),
  });
  cleanups.push(async () => {
    cevarr.mediaServers.stop();
    await cevarr.scheduler.stop();
  });

  db.run("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u', 'sam', '', 'admin', '')");
  const { sessionId, csrfToken } = createAuthService().createSession(db, "u");
  return {
    cevarr,
    db,
    requests,
    send: async (url, form) =>
      cevarr.app.handle(
        new Request(`http://localhost${url}`, {
          headers: { cookie: `cevarr_session=${sessionId}; cevarr_csrf=${csrfToken}` },
          ...(form === undefined
            ? {}
            : {
                method: "POST",
                body: new URLSearchParams({ ...form, csrf_token: csrfToken }),
              }),
        }),
      ),
  };
}

function partOf(route: string): string {
  return route.split("/")[1] ?? "";
}

function ownerOf(route: string): string {
  return PAGE_OWNERS.get(partOf(route)) ?? "core";
}

function routesOf({ app }: CevarrApp): string[] {
  return app.routes.map(({ method, path: route }) => `${method} ${route}`);
}

function jobsOf({ scheduler }: CevarrApp): string[] {
  return scheduler.list().map(({ name }) => name);
}

/** The first part of each address the page links or posts to. */
function linkedParts(html: string): string[] {
  return [...html.matchAll(/(?:href|action)="(?<url>\/[^"]*)"/gu)].map(
    ({ groups }) => /^\/(?<part>[a-z-]*)/u.exec(groups?.url ?? "")?.groups?.part ?? "",
  );
}

const COMBINATIONS: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
  ["nothing", {}],
  ...MODULE_IDS.map((id) => [id, { CEVARR_MODULES: id }] as const),
  ...READY_LINES.map((line) => [line, { COMPOSE_PROFILES: line }] as const),
  ["subtitles for videos that are there", { COMPOSE_PROFILES: "jellyfin", CEVARR_MODULES: "movies,tv,subtitles" }],
];

const CORE_PAGES = ["/", "/wanted", "/calendar", "/queue", "/history", "/scan", "/media-servers", "/system"];

test("the ready lines of the install guide are found", () => {
  expect(READY_LINES).toContain("music,jackett,navidrome");
  expect(READY_LINES.length).toBeGreaterThan(5);
});

describe.each(COMBINATIONS)("with %s", (_, env) => {
  const named = (env.CEVARR_MODULES ?? env.COMPOSE_PROFILES ?? "").split(",");
  const active = MODULE_IDS.filter((id) => named.includes(id));

  test("only the active modules have pages, jobs and media servers", () => {
    const { cevarr } = boot(env);
    const all = boot({ CEVARR_MODULES: MODULE_IDS.join(",") }).cevarr;
    const expected = new Set(["core", ...active]);
    const canImport = active.some((id) => IMPORTERS.has(id));

    expect(routesOf(cevarr).toSorted()).toEqual(
      routesOf(all)
        .filter((route) => (partOf(route) === "import" ? canImport : expected.has(ownerOf(route))))
        .toSorted(),
    );
    const moduleJobs = ALL_MODULES.filter(({ id }) => active.includes(id)).flatMap(({ jobs }) =>
      jobs.map(({ name }) => name),
    );
    const everyModuleJob = new Set(ALL_MODULES.flatMap(({ jobs }) => jobs.map(({ name }) => name)));
    expect(
      jobsOf(cevarr)
        .filter((name) => everyModuleJob.has(name))
        .toSorted(),
    ).toEqual(moduleJobs.toSorted());
    const servers = new Set(active.flatMap((id) => MEDIA_SERVERS_OF[id] ?? []));
    expect(cevarr.mediaServers.list.map(({ adapter }) => adapter.id).toSorted()).toEqual([...servers].toSorted());
  });

  test("no page leads to a module that is off, and nothing is asked of the network", async () => {
    const { send, requests } = boot(env);

    const pages = await Promise.all(
      CORE_PAGES.map(async (page) => {
        const response = await send(page);
        return { status: response.status, html: await response.text() };
      }),
    );

    expect(pages.map(({ status }) => status)).toEqual(CORE_PAGES.map(() => 200));
    const linked = new Set(
      pages.flatMap(({ html }) => linkedParts(html)).flatMap((part) => PAGE_OWNERS.get(part) ?? []),
    );
    expect([...linked].toSorted()).toEqual(active.toSorted());
    expect(requests).toEqual([]);
  });
});

test.each([
  { modules: "movies", told: 0 },
  { modules: "movies,subtitles", told: 1 },
])("a deleted movie reaches subtitles $told times with $modules", async ({ modules, told }) => {
  let calls = 0;
  const count = (): void => {
    calls += 1;
  };
  for (const subscription of subtitlesModule.events) {
    const handler = spyOn(subscription, "handler").mockImplementation(count);
    cleanups.push(() => {
      handler.mockRestore();
    });
  }
  const { db, send } = boot({ CEVARR_MODULES: modules });
  const library = createLibraryRepository(db);
  const root = library.addRootFolder("movies", "/nowhere/movies");
  const { id } = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "A",
    sortTitle: "A",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: root.id,
    folderPath: "",
  });
  db.run(
    `INSERT INTO media_files (item_id, path, relative_path, size, imported_at)
     VALUES (?, '/nowhere/movies/A.mkv', 'A.mkv', 1, '')`,
    [id],
  );

  const response = await send(`/movies/${String(id)}/delete`, { deleteFiles: "on" });

  expect(response.status).toBe(303);
  expect(library.findItemById(id)).toBeNull();
  expect(calls).toBe(told);
});
