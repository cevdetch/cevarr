import { afterEach, describe, expect, test } from "bun:test";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { todayIn } from "../../src/core/day";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(auth = false): Promise<LibraryApp> {
  const app = await bootLibraryApp({ auth, modules: ["movies", "tv", "music"] });
  apps.push(app);
  return app;
}

/** What the settings page shows once: the key, or the address that holds it. */
async function make(app: LibraryApp, name: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await app.post(`/settings/access/${name}`, [], headers);
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return /auth__note__path[^>]*>(?<shown>[^<]+)</u.exec(html)?.groups?.shown ?? "";
}

function withKey(key: string): Record<string, string> {
  return { "x-api-key": key };
}

function dayFrom(days: number): string {
  return todayIn("UTC", new Date(Date.now() + days * 86_400_000));
}

/** The lines of a calendar file, with the folded ones whole again. */
function unfolded(file: string): readonly string[] {
  return file.replaceAll("\r\n ", "").split("\r\n");
}

function addClient(app: LibraryApp): number {
  return app.downloads.createDownloadClient({
    name: "Box",
    type: "qbittorrent",
    baseUrl: "http://client.invalid",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  }).id;
}

/** Puts a download in the queue without a client having to know it. */
function enqueue(
  app: LibraryApp,
  itemId: number,
  releaseTitle: string,
): { readonly id: number; readonly grabbedAt: string } {
  return app.downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: addClient(app),
    releaseTitle,
    clientId: releaseTitle,
    category: "",
    status: "grabbed",
    size: 0,
  });
}

const ADDRESSES = ["status", "queue", "calendar", "other"];

describe("the keys", () => {
  test("nothing is told without one, whether they are on or off", async () => {
    const app = await boot(true);
    const ask = async (path: string, headers?: Record<string, string>): Promise<number> => {
      const { status } = await app.get(path, headers);
      return status;
    };
    const everything = async (): Promise<readonly number[]> =>
      Promise.all([...ADDRESSES.map(async (name) => ask(`/api/v1/${name}`)), ask("/calendar.ics")]);

    expect(await everything()).toEqual([401, 401, 401, 401, 401]);
    expect(await ask("/api/v1/status", withKey(""))).toBe(401);
    expect(await ask("/calendar.ics?key=")).toBe(401);
    // The rest still asks for an account.
    expect(await ask("/api/queue")).toBe(303);
  });

  test("each opens only its own part, without an account", async () => {
    const app = await boot();
    const key = await make(app, "api");
    const address = await make(app, "calendar");
    const feedKey = new URL(address).searchParams.get("key") ?? "";

    const opened = await app.get("/api/v1/status", withKey(key));
    expect(opened.status).toBe(200);
    const bearer = await app.get("/api/v1/status", { authorization: `Bearer ${key}` });
    expect(bearer.status).toBe(200);
    const feed = await app.get(`/calendar.ics?key=${feedKey}`);
    expect(feed.status).toBe(200);

    const crossed = await Promise.all([
      app.get("/api/v1/calendar", withKey(feedKey)),
      app.get(`/calendar.ics?key=${key}`),
      app.get(`/api/v1/status?key=${key}`),
    ]);
    expect(crossed.map(({ status }) => status)).toEqual([401, 401, 401]);
  });

  test("a key is stored as a fingerprint and shown only once", async () => {
    const app = await boot();
    const key = await make(app, "api");
    expect(key).toHaveLength(43);

    const values = app.db.query<{ value: string }, []>("SELECT value FROM settings").all();
    expect(JSON.stringify(values)).not.toContain(key);
    const { html } = await app.get("/settings?section=access");
    expect(html).not.toContain(key);
    expect(html).toContain("On since");
    expect(html).toContain("Replace the API key");
  });

  test("replacing or removing one ends it", async () => {
    const app = await boot();
    const first = await make(app, "api");
    const second = await make(app, "api");
    const old = await app.get("/api/v1/status", withKey(first));
    const current = await app.get("/api/v1/status", withKey(second));
    expect([old.status, current.status]).toEqual([401, 200]);

    const removed = await app.post("/settings/access/api/remove");
    expect(removed.headers.get("location")).toBe("/settings?section=access");
    const after = await app.get("/api/v1/status", withKey(second));
    expect(after.status).toBe(401);
    const { html } = await app.get("/settings?section=access");
    expect(html).toContain("Make an API key");
  });

  test("there are no others", async () => {
    const app = await boot();
    const made = await app.post("/settings/access/admin");
    const removed = await app.post("/settings/access/toString/remove");
    expect([made.status, removed.status]).toEqual([404, 404]);
  });

  test("making one takes a signed-in admin, and the addresses take no changes", async () => {
    const app = await boot(true);
    const made = await app.post("/settings/access/api");
    expect(made.headers.get("location")).toBe("/login");
    expect(app.settings.get("access.api")).toBe("");

    const changes = await Promise.all([app.post("/api/v1/status"), app.post("/calendar.ics")]);
    expect(changes.map(({ status }) => status)).toEqual([405, 405]);
    const head = await app.app.handle(new Request("http://localhost/calendar.ics", { method: "HEAD" }));
    expect(head.status).toBe(405);
  });

  test("the address follows a proxy that adds TLS", async () => {
    const app = await boot();
    const address = await make(app, "calendar", { host: "cevarr.example", "x-forwarded-proto": "https" });
    expect(address).toStartWith("https://cevarr.example/calendar.ics?key=");
  });
});

describe("the API", () => {
  test("the status has problems and counts, without paths", async () => {
    const app = await boot();
    app.library.addRootFolder("movies", "/nowhere/films");
    const itemId = app.addMovie("Film");
    for (const status of ["downloading", "failed", "completed", "imported"]) {
      const { id } = enqueue(app, itemId, `Film.2020.${status}`);
      app.downloads.updateDownload(id, { status });
    }
    const { html } = await app.get("/api/v1/status", withKey(await make(app, "api")));

    const answer: unknown = JSON.parse(html);
    expect(answer).toMatchObject({
      version: "0.1.0",
      queue: { total: 3, downloading: 1, paused: 0, failed: 1, waitingForImport: 1 },
    });
    expect(answer).toHaveProperty(
      "problems",
      expect.arrayContaining([{ area: "disks", name: "Movies", state: "Not found" }]),
    );
    expect(html).not.toContain("/nowhere");
    expect(html).not.toContain("client.invalid");
  });

  test("the queue names what each download is for", async () => {
    const app = await boot();
    const { id, grabbedAt } = enqueue(app, app.addMovie("Film"), "Film.2020.1080p");
    app.downloads.updateDownload(id, { status: "downloading", progress: 0.42, error: "/downloads/secret place" });
    const { html } = await app.get("/api/v1/queue", withKey(await make(app, "api")));

    expect(JSON.parse(html)).toEqual({
      downloads: [
        {
          id,
          title: "Film (2020)",
          release: "Film.2020.1080p",
          library: "movies",
          status: "downloading",
          percent: 42,
          secondsLeft: null,
          addedAt: grabbedAt,
          lastKnown: false,
        },
      ],
    });
  });

  test("the calendar holds the monitored releases of the days asked for", async () => {
    const app = await boot();
    const headers = withKey(await make(app, "api"));
    app.addMovie("Soon", dayFrom(3));
    app.addMovie("Later", dayFrom(60));
    app.addMovie("Ignored", dayFrom(3), false);
    const titles = async (query: string): Promise<readonly string[]> => {
      const { html } = await app.get(`/api/v1/calendar${query}`, headers);
      return [...html.matchAll(/"title":"(?<title>[^"]*)"/gu)].map(({ groups }) => groups?.title ?? "");
    };

    expect(await titles("")).toEqual(["Soon"]);
    expect(await titles("?all=true")).toEqual(["Ignored", "Soon"]);
    expect(await titles(`?from=${dayFrom(50)}&to=${dayFrom(70)}`)).toEqual(["Later"]);

    const { html } = await app.get("/api/v1/calendar", headers);
    expect(html).toContain('"kind":"movie"');
    expect(html).toContain('"state":"upcoming"');
  });

  test("an episode of a series that is not monitored is left out", async () => {
    const app = await boot();
    const seriesId = app.addSeries("Quiet", false);
    const seasonId = app.addSeason(seriesId, 1);
    app.addEpisode({ seriesId, seasonId, number: 1 }, { airDate: dayFrom(2) });
    const headers = withKey(await make(app, "api"));

    const usual = await app.get("/api/v1/calendar", headers);
    const all = await app.get("/api/v1/calendar?all=true", headers);
    expect(usual.html).not.toContain("Quiet");
    expect(all.html).toContain('"state":"notMonitored"');
  });

  test("days that cannot be read are refused, and so is an unknown address", async () => {
    const app = await boot();
    const headers = withKey(await make(app, "api"));
    const queries = ["?from=soon", "?from=2027-02-30", "?to=1", "?from=2027-02-01&to=2027-01-01", "?to=2099-01-01"];
    const answers = await Promise.all(queries.map(async (query) => app.get(`/api/v1/calendar${query}`, headers)));
    expect(answers.map(({ status }) => status)).toEqual([400, 400, 400, 400, 400]);

    const other = await app.get("/api/v1/other", headers);
    expect(other.status).toBe(404);
  });
});

test("the calendar file has a whole day for each release", async () => {
  const app = await boot();
  const seriesId = app.addSeries("Show; one, two");
  const seasonId = app.addSeason(seriesId, 1);
  const day = dayFrom(5);
  const episodeId = app.addEpisode({ seriesId, seasonId, number: 2 }, { airDate: day, title: "Ü".repeat(60) });
  app.addAlbum("Record", dayFrom(-3));
  app.addMovie("Long Ago", dayFrom(-90));
  const address = new URL(await make(app, "calendar"));
  const { html, response } = await app.get(`${address.pathname}${address.search}`);

  expect(response.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
  expect(html.split("\r\n").every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
  const lines = unfolded(html);
  expect(lines[0]).toBe("BEGIN:VCALENDAR");
  expect(lines).toContain(`UID:episode-${String(episodeId)}@cevarr`);
  expect(lines).toContain(`DTSTART;VALUE=DATE:${day.replaceAll("-", "")}`);
  expect(lines).toContain(String.raw`SUMMARY:Show\; one\, two S01E02 – ${"Ü".repeat(60)}`);
  expect(lines).toContain("SUMMARY:Artist – Record");
  expect(lines.some((line) => line.startsWith("URL:http://localhost/tv/"))).toBe(true);
  expect(html).not.toContain("Long Ago");
});
