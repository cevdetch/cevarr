/* eslint-disable import/max-dependencies -- the test wires the poll to the search that follows it */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createDownloadService, createLogger, createSeenReleases, createTmdbClient } from "../../src/core";
import { searchAfterRemoval } from "../../src/core/downloads/after-removal";
import type { DownloadRow } from "../../src/core/downloads/types";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import type { PublishEvent } from "../../src/core/modules";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const apps: LibraryApp[] = [];
const clients: FakeClient[] = [];
const logger = createLogger({ level: "error", sink: discardLogLine });

afterEach(async () => {
  setSystemTime();
  await Promise.all(clients.splice(0).map(async (client) => client.stop()));
  for (const app of apps.splice(0)) {
    app.close();
  }
});

const NEXT = "Film.2020.1080p.WEB-DL.x264-NEXT";

function release(title: string, hash: number): Release {
  return {
    title,
    size: 1_500_000_000,
    seeders: 20,
    leechers: 1,
    peers: 21,
    infohash: null,
    guid: title,
    indexer: "Fake",
    category: null,
    publishDate: "2020-01-05",
    link: `magnet:?xt=urn:btih:${String(hash).padStart(40, "0")}`,
  };
}

interface Setup {
  readonly app: LibraryApp;
  readonly fake: FakeClient;
  readonly movieId: number;
  readonly searches: string[];
  /** The downloads that are said to have failed for good. */
  readonly failed: number[];
  /** Adds a download of the film that the client has. */
  readonly add: (name: string, torrent?: Readonly<Record<string, unknown>>) => number;
  readonly row: (id: number) => DownloadRow | null;
  readonly change: (hash: string, torrent: Readonly<Record<string, unknown>>) => void;
  /** Runs the job every ten minutes, for so many minutes. */
  readonly pass: (minutes: number) => Promise<void>;
  /** Forgets all that is only in memory. */
  readonly restart: () => void;
}

async function setup(releases: readonly Release[] = [release(NEXT, 1)]): Promise<Setup> {
  const app = await bootLibraryApp();
  apps.push(app);
  const fake = startFakeClient();
  clients.push(fake);
  app.settings.set("downloads.stalledHours", "1");
  const client = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: fake.url,
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  app.indexers.add({
    name: "Fake",
    url: "http://localhost:1",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  const searches: string[] = [];
  const indexers: IndexerRegistry = {
    ...app.indexers,
    async search({ query }): Promise<Release[]> {
      searches.push(query);
      await Promise.resolve();
      return [...releases];
    },
  };
  const failed: number[] = [];
  const publish: PublishEvent = (event, payload) => {
    if (event === "download.failed" && "downloadId" in payload) {
      failed.push(payload.downloadId);
    }
  };
  const movieId = app.addMovie("Film");
  const { db, downloads } = app;
  const deps = { ...app, indexers, logger, publish, grabDecision: testGrabDecision(db, indexers) };
  let service = createDownloadService(deps);

  async function runJob(): Promise<void> {
    const removed = await service.poll();
    await searchAfterRemoval(
      {
        ...deps,
        downloadsService: service,
        seenReleases: createSeenReleases(db),
        metadata: createTmdbClient({ db, settings: app.settings, logger }),
      },
      removed,
    );
  }

  return {
    app,
    fake,
    movieId,
    searches,
    failed,
    add(name, torrent = {}): number {
      fake.torrents.set(name, { hash: name, name, state: "stalledDL", progress: 0.4, size: 1000, ...torrent });
      return downloads.createDownload({
        itemId: movieId,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        releaseTitle: `Film.2020.1080p.WEB-DL.x264-${name}`,
        clientId: name,
        category: "movies",
        status: "downloading",
        size: 0,
      }).id;
    },
    row: (id) => downloads.findDownload(id),
    change(hash, torrent): void {
      fake.torrents.set(hash, { ...fake.torrents.get(hash), ...torrent });
    },
    async pass(minutes): Promise<void> {
      for (let at = 0; at < minutes; at += 10) {
        setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
        // eslint-disable-next-line eslint/no-await-in-loop -- one run follows the other
        await runJob();
      }
    },
    restart(): void {
      service = createDownloadService(deps);
    },
  };
}

describe("a stalled download", () => {
  test("is removed with its files, blocked and replaced", async () => {
    const { app, fake, failed, movieId, add, row, pass } = await setup();
    const id = add("OLD");
    await pass(60);
    expect(row(id)?.status).toBe("downloading");
    await pass(10);

    expect(fake.deletedFiles).toEqual(["OLD"]);
    expect(app.releases.isBlocklisted("Film.2020.1080p.WEB-DL.x264-OLD")).toBe(true);
    expect(row(id)).toMatchObject({ status: "deleted", error: `Replaced by ${NEXT}` });
    const titles = app.downloads.listDownloads({ itemId: movieId }).map(({ releaseTitle }) => releaseTitle);
    expect(titles).toContain(NEXT);
    const events = app.downloads.listHistory({ itemId: movieId }).map(({ eventType }) => eventType);
    expect(events).toContain("failure");
    expect(events).toContain("retry");
    expect(failed).toEqual([]);
  });

  test("stays in the queue as failed when nothing replaces it", async () => {
    const { searches, failed, add, row, pass } = await setup([]);
    const id = add("OLD");
    await pass(70);

    expect(searches).not.toEqual([]);
    expect(row(id)).toMatchObject({ status: "failed", error: "Stalled download timeout (60min), removed" });
    await pass(20);
    expect(failed).toEqual([id]);
  });

  test("is found after a restart", async () => {
    const { fake, add, pass, restart } = await setup();
    add("OLD");
    await pass(50);
    restart();
    // The first answer after a restart only starts the clock again.
    await pass(20);
    expect(fake.deleted).toEqual([]);
    await pass(10);
    expect(fake.deleted).toEqual(["OLD"]);
  });

  test("keeps the files that another torrent uses", async () => {
    const { fake, add, change, pass } = await setup();
    add("OLD", { content_path: "/downloads/Film" });
    change("other", { hash: "other", name: "Film", state: "uploading", progress: 1, content_path: "/downloads/Film" });
    await pass(70);

    expect(fake.deleted).toEqual(["OLD"]);
    expect(fake.deletedFiles).toEqual([]);
  });

  test("is searched for three times a day at most", async () => {
    const { searches, add, row, pass } = await setup([]);
    const ids = ["A", "B", "C", "D"].map((name) => add(name));
    await pass(70);

    expect(ids.map((id) => row(id)?.status)).toEqual(["failed", "failed", "failed", "failed"]);
    const perSearch = new Set(searches).size;
    expect(searches).toHaveLength(3 * perSearch);

    add("E");
    await pass(70);
    expect(searches).toHaveLength(3 * perSearch);

    await pass(24 * 60);
    add("F");
    await pass(70);
    expect(searches).toHaveLength(4 * perSearch);
  });
});

describe("a download that is not stalled", () => {
  test.each(["queuedDL", "pausedDL", "stoppedDL", "checkingDL", "moving"])("in the state %s", async (state) => {
    const { fake, add, pass } = await setup();
    add("OLD", { state });
    await pass(180);

    expect(fake.deleted).toEqual([]);
  });

  test("while the client does not answer", async () => {
    const { fake, add, pass } = await setup();
    add("OLD");
    await pass(50);
    fake.reachable = false;
    await pass(180);
    fake.reachable = true;
    await pass(20);
    expect(fake.deleted).toEqual([]);
    await pass(10);
    expect(fake.deleted).toEqual(["OLD"]);
  });

  test("while the machine sleeps", async () => {
    const { fake, add, pass } = await setup();
    add("OLD");
    await pass(20);
    setSystemTime(new Date(Date.now() + 12 * 60 * 60 * 1000));
    await pass(10);

    expect(fake.deleted).toEqual([]);
  });

  test("when it was paused in between", async () => {
    const { fake, add, change, pass } = await setup();
    add("OLD");
    await pass(50);
    change("OLD", { state: "stoppedDL" });
    await pass(10);
    change("OLD", { state: "stalledDL" });
    await pass(40);

    expect(fake.deleted).toEqual([]);
  });

  test("with the limit turned off", async () => {
    const { app, fake, add, row, pass } = await setup();
    app.settings.set("downloads.stalledHours", "0");
    const id = add("OLD");
    await pass(180);

    expect(fake.deleted).toEqual([]);
    expect(row(id)?.status).toBe("downloading");
  });
});

describe("the limit in Settings", () => {
  test.each([
    ["6", "6"],
    ["0", "0"],
    ["", "0"],
    ["-2", "0"],
  ])("%p is stored as %s", async (typed, stored) => {
    const { app } = await setup();
    await app.post("/settings/download-clients/auto-import", [["stalledHours", typed]]);

    expect(app.settings.get("downloads.stalledHours")).toBe(stored);
    const { html } = await app.get("/settings?section=download-clients");
    expect(html).toContain("Remove stalled torrents after (hours)");
  });

  test("stays as it was when the form does not have it", async () => {
    const { app } = await setup();
    await app.post("/settings/download-clients/auto-import", [["autoImport", "on"]]);

    expect(app.settings.get("downloads.stalledHours")).toBe("1");
  });
});
