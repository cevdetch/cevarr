/* eslint-disable import/max-dependencies -- the test wires the poll to the search that follows it */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDownloadService, createLogger, createSeenReleases, createTmdbClient } from "../../src/core";
import { searchAfterRemoval } from "../../src/core/downloads/after-removal";
import { createSabnzbdAdapter } from "../../src/core/downloads/sabnzbd";
import type { DownloadRow } from "../../src/core/downloads/types";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { testGrabDecision } from "../fixtures/grab-decision";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";
import { startFakeSabnzbd } from "../fixtures/sabnzbd";
import type { FakeSabnzbd } from "../fixtures/sabnzbd";

const RELEASE = "Film.2020.1080p.WEB-DL.x264-GROUP";
const NEXT = "Film.2020.1080p.WEB-DL.x264-NEXT";
const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>';
const COMPLETE = "/downloads/usenet/complete/movies";
const logger = createLogger({ level: "error", sink: discardLogLine });
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

/** An indexer that answers a download link with what its path stands for. */
function startIndexer(): string {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/limit": {
          return new Response('<error code="500" description="Request limit reached"/>');
        }
        case "/gone": {
          return new Response("", { status: 404 });
        }
        case "/broken": {
          return new Response("", { status: 503 });
        }
        case "/page": {
          return new Response("<html>Sign in</html>");
        }
        default: {
          return new Response(NZB);
        }
      }
    },
  });
  cleanups.push(async () => {
    await server.stop(true);
  });
  return `http://localhost:${String(server.port)}`;
}

interface Setup {
  readonly app: LibraryApp;
  readonly fake: FakeSabnzbd;
  readonly indexer: string;
  readonly itemId: number;
  readonly clientId: number;
  /** What SABnzbd has as /downloads/usenet/complete/movies. */
  readonly folder: string;
  readonly service: ReturnType<typeof createDownloadService>;
  /** Adds the download of the film that SABnzbd knows as "job". */
  readonly add: (status?: string) => number;
  readonly row: (id: number) => DownloadRow | null;
  readonly poll: () => Promise<void>;
}

async function setup(): Promise<Setup> {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-sabnzbd-"));
  const app = await bootLibraryApp();
  const fake = startFakeSabnzbd();
  cleanups.push(fake.stop, app.close, () => {
    rmSync(directory, { recursive: true, force: true });
  });
  const indexer = startIndexer();
  const downloads = path.join(directory, "downloads");
  const folder = path.join(downloads, "usenet/complete/movies");
  mkdirSync(folder, { recursive: true });
  const itemId = app.addMovie("Film");
  const root = app.library.addRootFolder("movies", path.join(directory, "library"));
  app.db.run("UPDATE items SET root_folder_id = ?, folder_path = '' WHERE id = ?", [root.id, itemId]);
  const { id: clientId } = app.downloads.createDownloadClient({
    name: "SABnzbd",
    type: "sabnzbd",
    baseUrl: fake.url,
    username: "",
    password: fake.key,
    categoryMap: [],
    pathMapping: [{ remote: "/downloads", local: downloads }],
    enabled: true,
  });
  const { id: indexerId } = app.indexers.add({
    name: "Usenet",
    url: indexer,
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
    protocol: "usenet",
  });
  const next: Release = {
    title: NEXT,
    size: 1_500_000_000,
    seeders: 0,
    leechers: 0,
    peers: 0,
    infohash: null,
    guid: NEXT,
    indexer: "Usenet",
    protocol: "usenet",
    category: null,
    publishDate: "2020-01-05",
    link: `${indexer}/next.nzb`,
  };
  const indexers: IndexerRegistry = {
    ...app.indexers,
    async search(): Promise<Release[]> {
      await Promise.resolve();
      return [next];
    },
  };
  const deps = { ...app, indexers, logger, grabDecision: testGrabDecision(app.db, indexers) };
  const service = createDownloadService(deps);
  return {
    app,
    fake,
    indexer,
    itemId,
    clientId,
    folder,
    service,
    add: (status = "downloading") =>
      app.downloads.createDownload({
        itemId,
        episodeId: null,
        indexerId,
        downloadClientId: clientId,
        releaseTitle: RELEASE,
        clientId: "job",
        category: "movies",
        status,
        size: 0,
      }).id,
    row: (id) => app.downloads.findDownload(id),
    async poll(): Promise<void> {
      const removed = await service.poll();
      const metadata = createTmdbClient({ db: app.db, settings: app.settings, logger });
      const seenReleases = createSeenReleases(app.db);
      await searchAfterRemoval({ ...deps, downloadsService: service, seenReleases, metadata }, removed);
    },
  };
}

function finished(values: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    nzo_id: "job",
    name: RELEASE,
    category: "movies",
    status: "Completed",
    fail_message: "",
    storage: `${COMPLETE}/${RELEASE}/${RELEASE}.mkv`,
    ...values,
  };
}

function queued(values: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { nzo_id: "job", filename: RELEASE, cat: "movies", status: "Downloading", percentage: "40", ...values };
}

describe("a usenet release that is grabbed", () => {
  test("is handed over as a file, with the key in no address", async () => {
    const { app, fake, indexer, itemId, service } = await setup();
    const indexerId = app.indexers.list()[0]?.id;
    await service.grab({ itemId, releaseTitle: RELEASE, link: `${indexer}/1.nzb`, indexerId });

    expect(fake.called("addfile")).toEqual([
      expect.objectContaining({ nzbname: RELEASE, cat: "movies", pp: "3", nzbfile: NZB }),
    ]);
    expect(new Set(fake.paths)).toEqual(new Set(["/api"]));
    expect(app.downloads.listDownloadsByItem(itemId).map(({ clientId }) => clientId)).toEqual(["job-1"]);
  });

  test("gets a category of its own when there is none", async () => {
    const { fake } = await setup();
    const adapter = createSabnzbdAdapter({ baseUrl: fake.url, password: fake.key });
    await adapter.ensureCategory({ category: "Music", savePath: "" });
    await adapter.ensureCategory({ category: "music", savePath: "" });

    expect(fake.called("set_config")).toEqual([
      expect.objectContaining({ section: "categories", keyword: "Music", name: "Music", dir: "Music" }),
    ]);
  });

  test.each([
    ["/limit", "IndexerHandOutError", "Request limit reached"],
    ["/broken", "IndexerHandOutError", "HTTP 503"],
    ["/page", "IndexerHandOutError", "not an NZB file"],
    ["/gone", "ReleaseRejectedError", "no longer has this release"],
  ])("is not given to SABnzbd when the indexer answers %s", async (link, name, message) => {
    const { fake, indexer } = await setup();
    const adapter = createSabnzbdAdapter({ baseUrl: fake.url, password: fake.key });
    const added = adapter.add({ link: indexer + link, category: "movies", savePath: null, expectedName: RELEASE });

    await expect(added).rejects.toMatchObject({ name });
    await expect(added).rejects.toThrow(message);
    expect(fake.called("addfile")).toEqual([]);
  });

  test("is turned down when SABnzbd cannot use its file", async () => {
    const { fake, indexer } = await setup();
    fake.accepts = false;
    const adapter = createSabnzbdAdapter({ baseUrl: fake.url, password: fake.key });
    const added = adapter.add({ link: indexer, category: "movies", savePath: null, expectedName: RELEASE });

    await expect(added).rejects.toMatchObject({ name: "ReleaseRejectedError" });
  });
});

describe("a usenet download in the queue", () => {
  test("follows SABnzbd, and never stalls", async () => {
    const { app, fake, add, row, poll, service, clientId } = await setup();
    app.settings.set("downloads.stalledHours", "1");
    const id = add("grabbed");
    fake.queue.push(queued());
    await poll();
    expect(row(id)).toMatchObject({ status: "downloading", progress: 0.4, error: "" });
    app.db.run("UPDATE downloads SET idle_ms = 3000000 WHERE id = ?", [id]);
    await poll();
    expect(row(id)?.status).toBe("downloading");

    fake.queue[0] = queued({ timeleft: "1:02:03:04" });
    await poll();
    expect(service.secondsLeft({ downloadClientId: clientId, clientId: "JOB" })).toBe(93_784);
    fake.queue[0] = queued({ timeleft: "0:00:00" });
    await poll();
    expect(service.secondsLeft({ downloadClientId: clientId, clientId: "job" })).toBeNull();

    fake.queue[0] = queued({ status: "Paused", labels: ["DUPLICATE"] });
    await poll();
    expect(row(id)?.status).toBe("paused");

    fake.queue.length = 0;
    fake.history.push(finished({ status: "Repairing" }));
    await poll();
    expect(row(id)?.status).toBe("paused");
    expect(fake.called("queue", "delete")).toEqual([]);
  });

  test("says why a paused SABnzbd does not go on, until it does", async () => {
    const { fake, add, row, poll } = await setup();
    const id = add();
    fake.queue.push(queued());
    fake.state.paused = true;
    await poll();
    expect(row(id)).toMatchObject({ status: "downloading", error: "Waiting: SABnzbd is paused. Resume it there" });

    fake.state.diskspace1 = "0.30";
    await poll();
    expect(row(id)?.error).toContain("its disk is nearly full");

    fake.state.paused = false;
    await poll();
    expect(row(id)?.error).toBe("");
  });
});

describe("a usenet release that fails", () => {
  const INCOMPLETE = "Download failed - Not on your server(s) - https://sabnzbd.org/not-complete";

  test("is blocked and replaced", async () => {
    const { app, fake, itemId, add, row, poll } = await setup();
    const id = add();
    fake.history.push(finished({ status: "Failed", fail_message: INCOMPLETE, storage: "/incomplete/film" }));
    await poll();

    expect(fake.called("history", "delete")).toEqual([expect.objectContaining({ value: "job", del_files: "1" })]);
    expect(app.releases.isBlocklisted(RELEASE)).toBe(true);
    expect(fake.called("addfile").map(({ nzbname }) => nzbname)).toEqual([NEXT]);
    expect(row(id)).toMatchObject({ status: "deleted", error: `Replaced by ${NEXT}` });
    const [failure] = app.downloads.listHistory({ itemId, eventType: "failure" });
    expect(failure?.data.reason).toBe("SABnzbd: Download failed - Not on your server(s), removed");
  });

  test("is replaced too when it needs a password, in any language", async () => {
    const { app, fake, add, poll } = await setup();
    add();
    fake.words.set("ENCRYPTED", "VERSCHLÜSSELT");
    fake.queue.push(queued({ status: "Paused", labels: ["VERSCHLÜSSELT"] }));
    await poll();

    expect(fake.called("queue", "delete")).toEqual([expect.objectContaining({ value: "job", del_files: "1" })]);
    expect(app.releases.isBlocklisted(RELEASE)).toBe(true);
    expect(fake.queue.map(({ filename }) => filename)).toEqual([NEXT]);
  });

  test("takes what was unpacked with it", async () => {
    const { fake, folder, add, poll } = await setup();
    add();
    const left = path.join(folder, `_FAILED_${RELEASE}`);
    mkdirSync(left);
    writeFileSync(path.join(left, "part.mkv"), "part");
    fake.history.push(
      finished({ status: "Failed", fail_message: "Unpacking failed", storage: `${COMPLETE}/_FAILED_${RELEASE}` }),
    );
    await poll();

    expect(existsSync(left)).toBe(false);
    expect(existsSync(folder)).toBe(true);
  });

  test("is replaced three times a day at most", async () => {
    const { app, fake, itemId, add, row, poll } = await setup();
    for (let time = 0; time < 3; time += 1) {
      app.downloads.createHistory({
        itemId,
        episodeId: null,
        eventType: "failure",
        data: { releaseTitle: String(time), reason: "SABnzbd: Repair failed, removed" },
      });
    }
    const id = add();
    fake.history.push(finished({ status: "Failed", fail_message: INCOMPLETE }));
    await poll();

    expect(row(id)?.status).toBe("failed");
    expect(fake.called("addfile")).toEqual([]);
  });

  test("is left alone in a disabled client", async () => {
    const { app, fake, clientId, add, row, poll } = await setup();
    const id = add();
    app.downloads.updateDownloadClient(clientId, { enabled: false });
    fake.history.push(finished({ status: "Failed", fail_message: INCOMPLETE }));
    await poll();

    expect(row(id)?.status).toBe("failed");
    expect(fake.history).toHaveLength(1);
  });
});

describe("a full disk", () => {
  test("is no fault of the release, and a retry in SABnzbd goes on", async () => {
    const { app, fake, add, row, poll } = await setup();
    const id = add();
    const german = "Entpacken fehlgeschlagen, Schreibfehler / Festplatte voll?";
    fake.words.set("Unpacking failed, write error or disk is full?", german);
    fake.history.push(finished({ status: "Failed", fail_message: german }));
    await poll();
    expect(row(id)?.status).toBe("downloading");
    expect(row(id)?.error).toContain("Free up space");
    expect(app.releases.isBlocklisted(RELEASE)).toBe(false);
    expect(fake.history).toHaveLength(1);

    // SABnzbd gives the job a new id.
    fake.history.length = 0;
    fake.queue.push(queued({ nzo_id: "retried" }));
    await poll();
    await poll();
    expect(row(id)).toMatchObject({ status: "downloading", clientId: "retried", error: "" });
  });
});

const libraryFiles = (app: LibraryApp): readonly string[] =>
  app.db
    .query<{ path: string }, []>("SELECT path FROM media_files")
    .all()
    .map((file) => file.path);

describe("a finished usenet download", () => {
  function unpack(folder: string, files: readonly string[]): string {
    const own = path.join(folder, RELEASE);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(own, file)), { recursive: true });
      writeFileSync(path.join(own, file), "film");
    }
    return own;
  }

  test("is imported and leaves SABnzbd with its folder, whatever torrents do", async () => {
    const { app, fake, folder, add, row, poll } = await setup();
    app.settings.set("imports.removeTorrentAfterImport", "false");
    const id = add();
    const own = unpack(folder, [`${RELEASE}.mkv`, "film.nfo", "Sample/sample.mkv"]);
    fake.history.push(finished());
    await poll();

    expect(row(id)?.status).toBe("imported");
    expect(libraryFiles(app).map((file) => existsSync(file))).toEqual([true]);
    expect(fake.history).toEqual([]);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(folder)).toBe(true);
    await poll();
    expect(row(id)?.status).toBe("imported");
  });

  test("goes after an import by hand", async () => {
    const { app, fake, folder, service, add, poll } = await setup();
    app.settings.set("downloads.autoImport", "false");
    const id = add();
    const own = unpack(folder, [`${RELEASE}.mkv`]);
    fake.history.push(finished());
    await poll();
    expect(existsSync(own)).toBe(true);
    await service.importDownload(id, { sourcePath: own });

    expect(fake.history).toEqual([]);
    expect(existsSync(own)).toBe(false);
  });

  test("keeps a folder that still holds something to import", async () => {
    const { fake, folder, add, row, poll } = await setup();
    const id = add();
    const own = unpack(folder, [`${RELEASE}.mkv`, "Bonus/Another.Film.2019.1080p.mkv"]);
    writeFileSync(path.join(own, `${RELEASE}.mkv`), "a longer film");
    fake.history.push(finished({ storage: `${COMPLETE}/${RELEASE}` }));
    await poll();

    expect(row(id)?.status).toBe("imported");
    expect(existsSync(path.join(own, "Bonus/Another.Film.2019.1080p.mkv"))).toBe(true);
  });

  test("is not imported from a folder it shares with others", async () => {
    const { fake, folder, add, row, poll } = await setup();
    const id = add();
    writeFileSync(path.join(folder, "abc.mkv"), "film");
    writeFileSync(path.join(folder, "other.mkv"), "other");
    fake.history.push(finished({ storage: `${COMPLETE}/abc.mkv` }));
    await poll();

    expect(row(id)?.status).toBe("completed");
    expect(existsSync(path.join(folder, "other.mkv"))).toBe(true);
  });

  test("goes with its files when its title is deleted with them", async () => {
    const { app, fake, itemId, folder, service, add, poll } = await setup();
    app.settings.set("downloads.autoImport", "false");
    add();
    const own = unpack(folder, [`${RELEASE}.mkv`]);
    fake.history.push(finished());
    await poll();
    await service.deleteForItem(itemId, true);

    expect(existsSync(own)).toBe(false);
    expect(existsSync(folder)).toBe(true);
  });

  test.each([
    [`${COMPLETE}/${RELEASE}`, "movies", `${COMPLETE}/${RELEASE}`],
    [`${COMPLETE}/${RELEASE}.1/CD1/film.mkv`, "movies", `${COMPLETE}/${RELEASE}.1`],
    [`${COMPLETE}/${RELEASE}.mkv`, "movies", `${COMPLETE}/${RELEASE}.mkv`],
    [`/complete/${RELEASE}/film.mkv`, RELEASE, `/complete/${RELEASE}`],
  ])("has %s to itself in %s", async (storage, category, contentPath) => {
    const { fake } = await setup();
    fake.history.push(finished({ storage, category }));
    const [item] = await createSabnzbdAdapter({ baseUrl: fake.url, password: fake.key }).list();

    expect(item?.contentPath).toBe(contentPath);
    expect(item?.savePath === item?.contentPath).toBe(category === RELEASE);
  });
});

describe("SABnzbd in the pages", () => {
  const NEW = [
    ["name", "Usenet"],
    ["type", "sabnzbd"],
  ] as const;

  test("is added and tested in the settings", async () => {
    const { app, fake } = await setup();
    await app.post("/settings/download-clients", [...NEW, ["baseUrl", fake.url], ["password", "wrong"]]);
    const client = app.downloads.listDownloadClients().find(({ name }) => name === "Usenet");
    expect(client).toMatchObject({ type: "sabnzbd", username: "" });

    const target = `/settings/download-clients/${String(client?.id)}`;
    expect(flashOf(await app.post(`${target}/test`))).toContain("SABnzbd refused the API key.");
    const { html } = await app.get(`${target}/edit`);
    expect(html).toContain("API key");
    expect(html).not.toContain('name="username"');

    await app.post(`${target}/edit`, [
      ["name", "Usenet"],
      ["baseUrl", fake.url],
      ["password", fake.key],
      ["enabled", "on"],
    ]);
    expect(flashOf(await app.post(`${target}/test`))).toContain("0 download(s) visible.");
    await app.post(`${target}/edit`, [
      ["name", "Usenet"],
      ["baseUrl", `${fake.url}/sabnzbd`],
      ["enabled", "on"],
    ]);
    expect(flashOf(await app.post(`${target}/test`))).toContain("SABnzbd is at another address.");
  });

  test("an unknown type is not added", async () => {
    const { app, fake } = await setup();
    const response = await app.post("/settings/download-clients", [
      ["name", "X"],
      ["type", "x"],
      ["baseUrl", fake.url],
    ]);

    expect(response.status).toBe(400);
    expect(app.downloads.listDownloadClients()).toHaveLength(1);
  });

  test("a removal from the queue says that it is final", async () => {
    const { app, fake, add, row } = await setup();
    const id = add();
    fake.queue.push(queued());
    const pages = downloadsRoutes({ ...app, logger });
    const queue = await pages.handle(new Request("http://localhost/queue"));
    const html = await queue.text();
    expect(html).toContain("with what was downloaded so far. You cannot undo this.");
    expect(html).toContain("They are removed with what was downloaded so far. You cannot undo that.");

    const address = `http://localhost/queue/${String(id)}/delete`;
    const removed = await pages.handle(new Request(address, { method: "POST" }));
    expect(flashOf(removed)).not.toContain("/undo/");
    expect(row(id)?.status).toBe("deleted");
    expect(fake.queue).toEqual([]);
  });
});
