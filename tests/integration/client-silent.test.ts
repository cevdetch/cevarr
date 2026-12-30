import { afterEach, describe, expect, test } from "bun:test";
import { createLogger } from "../../src/core";
import type { DownloadClientRow } from "../../src/core/downloads/types";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { discardLogLine } from "../fixtures/logs";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];
const clients: FakeClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.stop()));
  for (const app of apps.splice(0)) {
    app.close();
  }
});

interface Setup {
  readonly app: LibraryApp;
  readonly fake: FakeClient;
  readonly client: DownloadClientRow;
  readonly movieId: number;
  readonly poll: (times: number) => Promise<void>;
}

async function setup(status = "downloading"): Promise<Setup> {
  const app = await bootLibraryApp();
  apps.push(app);
  const fake = startFakeClient();
  clients.push(fake);
  const client = app.downloads.createDownloadClient({
    name: "Seedbox <1>",
    type: "qbittorrent",
    baseUrl: fake.url,
    username: "admin",
    password: "hunter2",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const movieId = app.addMovie("Film");
  app.downloads.createDownload({
    itemId: movieId,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: "Film.2020.1080p.WEB-DL",
    clientId: "film-hash",
    category: "movies",
    status,
    size: 0,
  });
  fake.torrents.set("film-hash", {
    hash: "film-hash",
    name: "Film",
    state: status === "paused" ? "pausedDL" : "downloading",
    progress: 0.4,
    size: 1000,
    save_path: "/downloads",
    category: "movies",
  });
  app.app.use(
    downloadsRoutes({
      downloads: app.downloads,
      downloadsService: app.downloadsService,
      library: app.library,
      settings: app.settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    }),
  );
  return {
    app,
    fake,
    client,
    movieId,
    async poll(times: number): Promise<void> {
      for (let at = 0; at < times; at += 1) {
        // eslint-disable-next-line eslint/no-await-in-loop -- polls follow one another
        await app.downloadsService.poll();
      }
    },
  };
}

const WORDS = "Seedbox &lt;1&gt; has returned errors since";
function pagesOf(movieId: number): string[] {
  return ["/", "/queue", `/movies/${String(movieId)}`, "/settings?section=download-clients"];
}

async function apiQueue(app: LibraryApp): Promise<{ clientNotice: string; downloads: { lastKnown: boolean }[] }> {
  const { html } = await app.get("/api/queue");
  return JSON.parse(html) as { clientNotice: string; downloads: { lastKnown: boolean }[] };
}

describe("a download client that does not answer", () => {
  test("is told from one that answers on the health page", async () => {
    const { app, fake, poll } = await setup();
    const before = await app.get("/system");
    expect(before.html).toContain("Not asked since Cevarr started.");
    await poll(1);
    const answering = await app.get("/system");
    expect(answering.html).toContain("Last answered");
    fake.reachable = false;
    await poll(2);
    const silent = await app.get("/system");
    expect(silent.html).toContain(WORDS);
    expect(silent.html).not.toContain("Last answered");
  });

  test("says nothing after one failed poll", async () => {
    const { app, fake, movieId, poll } = await setup();
    await poll(1);
    fake.reachable = false;
    await poll(1);

    expect(app.downloadsService.silentClients()).toEqual([]);
    for (const path of pagesOf(movieId)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).not.toContain(WORDS);
      expect(html).not.toContain("progress--stale");
    }
  });

  test("is named on every page from the second failed poll, until it answers", async () => {
    const { app, fake, movieId, poll } = await setup();
    await poll(1);
    fake.reachable = false;
    await poll(2);

    for (const path of pagesOf(movieId)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).toContain(WORDS);
      expect(html).toContain("Progress shown is from then.");
      expect(html).not.toContain("Seedbox <1>");
      expect(html).not.toContain("hunter2");
    }
    for (const path of pagesOf(movieId).slice(0, 3)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).toContain("progress--stale");
      expect(html).toContain("Last known progress");
    }
    const down = await apiQueue(app);
    expect(down.clientNotice).toContain(WORDS);
    expect(down.downloads.map((row) => row.lastKnown)).toEqual([true]);
    // The controls stay usable.
    const queue = await app.get("/queue");
    expect(queue.html).toContain('action="/queue/1/pause"');

    fake.reachable = true;
    await poll(1);
    for (const path of pagesOf(movieId)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).not.toContain(WORDS);
      expect(html).not.toContain("progress--stale");
    }
    const back = await apiQueue(app);
    expect(back.clientNotice).toBe("");
    expect(back.downloads.map((row) => row.lastKnown)).toEqual([false]);
  });

  test("leaves failed and completed rows as they are", async () => {
    for (const status of ["failed", "completed"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one app at a time
      const { app, fake, poll } = await setup(status);
      fake.reachable = false;
      // eslint-disable-next-line eslint/no-await-in-loop -- polls follow one another
      await poll(2);
      // eslint-disable-next-line eslint/no-await-in-loop -- one app at a time
      const back = await apiQueue(app);
      expect(back.downloads.map((row) => row.lastKnown)).toEqual([false]);
    }
  });

  test("says that there was no answer since the start", async () => {
    const { app, fake, poll } = await setup("paused");
    fake.refusing = true;
    await poll(2);

    const [silent] = app.downloadsService.silentClients();
    expect(silent).toMatchObject({ reason: "login refused", lastAnswer: null });
    const { html } = await app.get("/");
    expect(html).toContain("Seedbox &lt;1&gt; has refused the login since");
    expect(html).toContain("Progress shown is from before then.");
    expect(html).toContain("1, login refused");
    expect(html).toContain("health__dot--warn");
    expect(html).toContain("Last known progress");
  });

  test("tells a closed port from a refused login", async () => {
    const { app, client, poll } = await setup();
    app.downloads.updateDownloadClient(client.id, { baseUrl: "http://127.0.0.1:1" });
    await poll(2);

    expect(app.downloadsService.silentClients()).toMatchObject([{ reason: "unreachable" }]);
    const { html } = await app.get("/queue");
    expect(html).toContain("has not answered since");
  });

  test("is forgotten when the client is changed, disabled or deleted", async () => {
    const { app, fake, client, poll } = await setup();
    fake.reachable = false;
    const silent = (): number => app.downloadsService.silentClients().length;

    await poll(2);
    app.downloads.updateDownloadClient(client.id, { name: "Renamed" });
    expect(silent()).toBe(0);

    await poll(2);
    app.downloads.updateDownloadClient(client.id, { enabled: false });
    expect(silent()).toBe(0);
    await poll(2);
    expect(silent()).toBe(0);
    app.downloads.updateDownloadClient(client.id, { enabled: true });
    expect(silent()).toBe(0);

    await poll(2);
    expect(silent()).toBe(1);
    app.db.prepare("DELETE FROM downloads").run();
    app.downloads.deleteDownloadClient(client.id);
    expect(silent()).toBe(0);
  });
});

describe("a download client that is disabled", () => {
  test("shows its progress as last known until it is enabled again", async () => {
    const { app, client, movieId, poll } = await setup();
    await poll(1);
    app.downloads.updateDownloadClient(client.id, { enabled: false });
    const pages = pagesOf(movieId).slice(0, 3);

    for (const path of pages) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).toContain("progress--stale");
      expect(html).toContain("Last known progress");
    }
    const off = await apiQueue(app);
    expect(off.downloads.map((row) => row.lastKnown)).toEqual([true]);

    app.downloads.updateDownloadClient(client.id, { enabled: true });
    for (const path of pages) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).not.toContain("progress--stale");
    }
    const on = await apiQueue(app);
    expect(on.downloads.map((row) => row.lastKnown)).toEqual([false]);
  });

  test("leaves failed and completed rows as they are", async () => {
    for (const status of ["failed", "completed"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one app at a time
      const { app, client } = await setup(status);
      app.downloads.updateDownloadClient(client.id, { enabled: false });
      // eslint-disable-next-line eslint/no-await-in-loop -- one app at a time
      const off = await apiQueue(app);
      expect(off.downloads.map((row) => row.lastKnown)).toEqual([false]);
    }
  });
});
