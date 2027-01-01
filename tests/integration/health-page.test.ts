import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { createLogger, createTmdbClient } from "../../src/core";
import type { MetadataProvider } from "../../src/core";
import type { MediaServerStatus } from "../../src/core/media-servers/service";
import { MEDIA_SERVERS } from "../../src/core/media-servers/settings";
import { bootLibraryApp } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";
import { lineOfText } from "../fixtures/page-text";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(options?: AppOptions): Promise<LibraryApp> {
  const app = await bootLibraryApp(options);
  apps.push(app);
  return app;
}

/** The text of the card with this heading; empty when it is not on the page. */
async function card(app: LibraryApp, title: string): Promise<string> {
  const { html } = await app.get("/system");
  const section =
    html.split("<section").find((part) => part.includes(`${title}\n`) || part.includes(`>${title}<`)) ?? "";
  return lineOfText(section);
}

async function dashboard(app: LibraryApp): Promise<string> {
  const { html } = await app.get("/");
  return html;
}

function idle(): undefined {
  return undefined;
}

async function done(): Promise<{ ok: boolean; message: string }> {
  await Promise.resolve();
  return { ok: true, message: "" };
}

async function nowhere(): Promise<null> {
  await Promise.resolve();
  return null;
}

async function noWatchedAccounts(): Promise<readonly []> {
  await Promise.resolve();
  return [];
}

async function noWatchedSnapshot(): Promise<{
  readonly activeAccountIds: readonly [];
  readonly byAccount: ReadonlyMap<string, readonly []>;
}> {
  await Promise.resolve();
  return { activeAccountIds: [], byAccount: new Map() };
}

function addIndexer(app: LibraryApp): number {
  return app.indexers.add({
    name: "Fake <Indexer>",
    url: "http://fake",
    apiKey: null,
    enabled: true,
    priority: 1,
    mediaScope: "movies",
    rateLimitMs: 0,
  }).id;
}

type Jobs = NonNullable<AppOptions["jobs"]>;

function jobsWith(runs: ReturnType<Jobs["listRuns"]>): Jobs {
  return {
    list: () => [
      { name: "a.first", label: "First job", nextRunAt: "2026-12-30T12:00:00.000Z" },
      { name: "b.second", label: "Second job", nextRunAt: "2026-12-30T11:00:00.000Z" },
      { name: "c.third", label: "Third job" },
    ],
    isRunning: (name) => name === "a.first",
    run: async () => {
      await Promise.resolve();
    },
    listRuns: (query) => runs.filter(({ jobName }) => jobName === query?.jobName),
  };
}

function run(jobName: string, status: string, error: string | null = null): ReturnType<Jobs["listRuns"]>[number] {
  const startedAt = "2026-12-30T10:00:00.000Z";
  return { jobName, status, error, startedAt, finishedAt: status === "running" ? null : startedAt };
}

describe("the health page", () => {
  test("is in the navigation, and leaves the container check as it is", async () => {
    const app = await boot();
    const { html, status } = await app.get("/system");

    expect(status).toBe(200);
    expect(html).toContain('href="/system"');
    expect(html).toContain("<title>Health");
  });

  test("asks for sign-in", async () => {
    const app = await boot({ auth: true });
    const { status } = await app.get("/system");

    expect(status).not.toBe(200);
  });

  test("shows the space of a folder's disk, and names a folder that is not there", async () => {
    const app = await boot({ modules: ["movies", "tv"] });
    app.library.addRootFolder("movies", tmpdir());
    app.library.addRootFolder("tv", "/no/such/folder");
    // Its module is off, so it leaves no trace.
    app.library.addRootFolder("music", "/no/such/music");
    const text = await card(app, "Disk space");

    expect(text).toMatch(/[\d.]+ [KMGT]B free of [\d.]+ [KMGT]B/u);
    expect(text).toContain(`Movies: ${tmpdir()}`);
    expect(text).toContain("/no/such/folder The folder does not exist.");
    expect(text).not.toContain("music");
  });

  test("says how the indexers did when last checked", async () => {
    const app = await boot();
    expect(await card(app, "Indexers")).toContain("No indexer is searched");
    const id = addIndexer(app);
    expect(await card(app, "Indexers")).toContain("Not checked yet");
    app.indexers.setHealth(id, 0, true);
    expect(await card(app, "Indexers")).toContain("Working");
    app.indexers.setHealth(id, 3, false);
    const text = await card(app, "Indexers");

    expect(text).toContain("Fake &lt;Indexer&gt;");
    expect(text).toContain("Failed 3 times in a row.");
    expect(text).toContain("Failing");
  });

  test("names the failed jobs with their reason, and counts the others", async () => {
    const reason = "GET http://tracker.example/?apikey=0123456789 failed";
    const app = await boot({
      jobs: jobsWith([run("a.first", "running"), run("a.first", "success"), run("b.second", "failed", reason)]),
    });
    const text = await card(app, "Jobs");

    expect(text).toContain("Second job");
    expect(text).toContain("Failed");
    expect(text).not.toContain("0123456789");
    expect(text).toContain("1 job worked the last time. 1 has not run yet. Running now: First job. Next: Second job,");
  });

  test("a key TMDB refuses is named here, on the dashboard and beside the key", async () => {
    let state: "accepted" | "refused" = "refused";
    const base = await boot();
    const logger = createLogger({ level: "error", sink: discardLogLine });
    const metadata: MetadataProvider = {
      ...createTmdbClient({ db: base.db, settings: base.settings, logger }),
      keyState: () => state,
    };
    const app = await boot({ modules: ["movies"], metadata });
    expect(await card(app, "Connected services")).toContain("Key missing");
    app.settings.set("metadata.tmdbApiKey", "0123456789");

    expect(await card(app, "Connected services")).toContain("Key refused");
    expect(await dashboard(app)).toContain("TMDB refuses the saved key");
    const refused = await app.get("/settings?section=metadata");
    expect(refused.html).toContain("TMDB refuses the saved key");
    state = "accepted";
    const accepted = await app.get("/settings?section=metadata");
    expect(accepted.html).not.toContain("TMDB refuses the saved key");
    expect(await card(app, "Connected services")).toContain("Working");
    expect(await dashboard(app)).not.toContain("TMDB refuses the saved key");
  });

  test("a library that does not ask TMDB leaves it out", async () => {
    const app = await boot({ modules: ["music"] });

    expect(await card(app, "Connected services")).toBe("");
    expect(await dashboard(app)).not.toContain("TMDB metadata");
  });

  test("lists the media servers that are on, with what went wrong", async () => {
    const service = { configured: true, on: true, pending: false, watcherOnly: false, report: null, lastScan: null };
    const base = {
      changed: idle,
      listens: (): boolean => true,
      scanAll: done,
      connect: done,
      itemPage: nowhere,
      watchedAccounts: noWatchedAccounts,
      watchedSnapshot: noWatchedSnapshot,
      stop: idle,
    };
    const mediaServers = MEDIA_SERVERS.slice(0, 3).map((adapter, index) => ({
      adapter,
      service: {
        ...base,
        switchOn: done,
        status: (): MediaServerStatus => ({
          ...service,
          on: index < 2,
          error: index === 0 ? "It refuses the <key>." : null,
        }),
      },
    }));
    const app = await boot({ modules: ["music"], mediaServers });
    const text = await card(app, "Connected services");
    const [failing, unasked, off] = MEDIA_SERVERS;

    expect(text).toContain(`${failing?.name ?? ""} It refuses the &lt;key&gt;. Failing`);
    expect(text).toContain(`${unasked?.name ?? ""} Not asked since Cevarr started.`);
    expect(text).not.toContain(off?.name ?? "none");
  });
});
