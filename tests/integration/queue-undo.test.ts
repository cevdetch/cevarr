/* eslint-disable import/max-dependencies -- the queue and undo routes run over the real services */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type { DownloadRepository, DownloadService } from "../../src/core";
import { listSnapshots } from "../../src/core/undo";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withUndoRoutes } from "../../src/ui/routes/undo-routes";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const HASH = "a".repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}&tr=http%3A%2F%2Ftracker`;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- the client stops before its database closes
    await cleanup();
  }
});

interface Queue {
  readonly client: FakeClient;
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly service: DownloadService;
  readonly id: number;
  /** Presses a button of the download and returns the message shown. */
  readonly press: (action: "pause" | "resume" | "retry" | "delete") => Promise<string>;
  /** Applies a bulk action to the download and returns the message shown. */
  readonly bulk: (action: "pause" | "remove") => Promise<string>;
  /** Presses the newest undo button and returns the message shown. */
  readonly undo: () => Promise<string>;
  /** The queue page as it follows a press that answered with this cookie. */
  readonly page: (cookie?: string) => Promise<string>;
}

function boot(status = "downloading"): Queue {
  const client = startFakeClient();
  cleanups.push(client.stop);
  client.torrents.set(HASH, {
    hash: HASH,
    name: "Film",
    state: "downloading",
    progress: 0.5,
    magnet_uri: MAGNET,
    category: "movies",
    save_path: "/downloads/elsewhere",
    auto_tmm: false,
  });
  const { db, close } = createTestDatabase("cevarr-queue-undo-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases: createReleasesRepository(db),
    settings,
    logger,
  });
  const { id: downloadClientId } = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const releaseTitle = `Film.${crypto.randomUUID()}`;
  const { id } = downloads.createDownload({
    itemId: null,
    episodeId: null,
    indexerId: null,
    downloadClientId,
    releaseTitle,
    clientId: HASH,
    category: "movies",
    status,
    size: 0,
  });
  // Past the time in which a grab may be missing from the client.
  db.query("UPDATE downloads SET grabbed_at = ?").run(new Date(0).toISOString());
  const deps = { db, logger, settings, library, downloads, downloadsService };
  return {
    client,
    db,
    downloads,
    service: downloadsService,
    id,
    async press(action): Promise<string> {
      const response = await downloadsRoutes(deps).handle(
        new Request(`http://localhost/queue/${String(id)}/${action}`, { method: "POST" }),
      );
      return decodeURIComponent(response.headers.get("set-cookie") ?? "");
    },
    async bulk(action): Promise<string> {
      const body = new URLSearchParams({ action, ids: String(id) });
      const response = await downloadsRoutes(deps).handle(
        new Request("http://localhost/queue/bulk", {
          method: "POST",
          body,
        }),
      );
      return decodeURIComponent(response.headers.get("set-cookie") ?? "");
    },
    async page(cookie = ""): Promise<string> {
      const response = await downloadsRoutes(deps).handle(
        new Request("http://localhost/queue", { headers: { cookie } }),
      );
      return response.text();
    },
    async undo(): Promise<string> {
      const snapshot = listSnapshots().findLast((entry) => entry.title === releaseTitle);
      const response = await withUndoRoutes(new Elysia(), deps).handle(
        new Request(`http://localhost/undo/${snapshot?.token ?? ""}`, { method: "POST" }),
      );
      return decodeURIComponent(response.headers.get("set-cookie") ?? "");
    },
  };
}

describe("undo of a queue removal", () => {
  test("history records the removal and then the undo", async () => {
    const queue = boot();
    const events = (): string[] => queue.downloads.listHistory().map((row) => row.eventType);

    await queue.press("delete");
    expect(events()).toEqual(["removed"]);
    expect(queue.downloads.listHistory()[0]?.data.releaseTitle).toStartWith("Film.");

    await queue.undo();
    expect(events()).toEqual(["undone", "removed"]);
    expect(queue.downloads.listHistory()[0]?.data.what).toBe("the removal from the queue of");
  });

  test("is not offered below the message that offers it", async () => {
    const queue = boot();

    const cookie = await queue.press("delete");
    const undo = `action="${/\/undo\/[\w\-]+/v.exec(cookie)?.[0] ?? "no undo"}"`;

    const [sent = ""] = cookie.split(";");
    expect(await queue.page(sent)).not.toContain(undo);
    expect(await queue.page()).toContain(undo);
  });

  test("adds the torrent again where it was", async () => {
    const queue = boot();
    await queue.press("delete");
    expect(queue.client.torrents.size).toBe(0);

    await queue.undo();
    await queue.service.poll();

    expect(queue.client.added).toEqual([
      {
        torrents: "torrent file",
        category: "movies",
        autoTMM: "false",
        savepath: "/downloads/elsewhere",
        stopped: "false",
        paused: "false",
      },
    ]);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("downloading");
  });

  test("uses the magnet link when the client cannot export the torrent", async () => {
    const queue = boot("paused");
    queue.client.exports = false;
    await queue.press("delete");

    await queue.undo();

    expect(queue.client.added[0]).toMatchObject({ urls: MAGNET, stopped: "true", paused: "true" });
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("paused");
  });

  test("keeps the download removed when the torrent is gone for good", async () => {
    const queue = boot();
    queue.client.torrents.clear();
    await queue.press("delete");

    const message = await queue.undo();
    await queue.service.poll();

    expect(message).toContain("no longer in the download client");
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");
  });

  test("can be tried again when the client did not answer", async () => {
    const queue = boot();
    await queue.press("delete");
    queue.client.reachable = false;

    const message = await queue.undo();
    expect(message).toContain("Try again");
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");
    queue.client.reachable = true;
    await queue.undo();

    expect(queue.downloads.findDownload(queue.id)?.status).toBe("downloading");
    expect(queue.client.added).toHaveLength(1);
  });

  test("does not add a release that was grabbed again meanwhile", async () => {
    const queue = boot();
    await queue.press("delete");
    const removed = queue.downloads.findDownload(queue.id);
    queue.downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: removed?.downloadClientId ?? 0,
      releaseTitle: "Again",
      clientId: HASH,
      category: "movies",
      status: "grabbed",
      size: 0,
    });

    expect(await queue.undo()).toContain("already in the queue again");
    expect(queue.client.added).toEqual([]);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");
  });
});

describe("a download client that does not answer", () => {
  test.each([
    { action: "pause", status: "downloading" },
    { action: "resume", status: "paused" },
  ] as const)("$action changes nothing and can be tried again", async ({ action, status }) => {
    const queue = boot(status);
    queue.client.reachable = false;

    const message = await queue.press(action);

    expect(message).toContain("could not be reached");
    expect(message).toContain(`/queue/${String(queue.id)}/${action}`);
    expect(message).toContain("Try again");
    expect(queue.downloads.findDownload(queue.id)?.status).toBe(status);
    expect(listSnapshots().some((entry) => message.includes(entry.token))).toBe(false);
  });

  test("a removal says that the torrent is still in the client", async () => {
    const queue = boot();
    queue.client.reachable = false;

    expect(await queue.press("delete")).toContain("it is still there");
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");
  });

  test.each([
    { action: "pause", before: "downloading", after: "paused" },
    { action: "resume", before: "paused", after: "downloading" },
  ] as const)("undo of $action can be tried again", async ({ action, before, after }) => {
    const queue = boot(before);
    await queue.press(action);
    queue.client.reachable = false;

    expect(await queue.undo()).toContain("Try again");
    expect(queue.downloads.findDownload(queue.id)?.status).toBe(after);

    queue.client.reachable = true;
    await queue.undo();
    expect(queue.downloads.findDownload(queue.id)?.status).toBe(before);
  });
});

function disable(queue: Queue): void {
  queue.db.run("UPDATE download_clients SET enabled = 0");
}

describe("a download client that is disabled", () => {
  test.each([
    { action: "pause", status: "downloading", done: "paused" },
    { action: "resume", status: "paused", done: "resumed" },
  ] as const)("$action is refused before the client is asked", async ({ action, status, done }) => {
    const queue = boot(status);
    disable(queue);

    const message = await queue.press(action);

    expect(message).toContain(`was not ${done}: its download client is disabled.`);
    expect(message).toContain("/settings?section=download-clients");
    expect(queue.client.torrents.get(HASH)?.state).toBe("downloading");
    expect(queue.client.paused).toEqual([]);
    expect(queue.client.resumed).toEqual([]);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe(status);
    expect(await queue.service[action](queue.id)).toBe("disabled");
    expect(listSnapshots().some((entry) => message.includes(entry.token))).toBe(false);
  });

  test.each([
    { action: "pause", status: "downloading" },
    { action: "resume", status: "paused" },
  ] as const)("the $action button is disabled and says why", async ({ action, status }) => {
    const queue = boot(status);
    disable(queue);

    queue.downloads.createDownloadClient({
      name: "Second",
      type: "qbittorrent",
      baseUrl: queue.client.url,
      username: "admin",
      password: "secret",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const html = await queue.page();
    const reason = `client-reason-${String(queue.id)}`;

    expect(html).toContain(`/queue/${String(queue.id)}/${action}`);
    expect(html).toMatch(new RegExp(`<button(?=[^>]*\\sdisabled)(?=[^>]*aria-describedby="[^"]*${reason})[^>]*>`, "u"));
    expect(html).toContain("its download client is disabled.");
    expect(html).toContain("so it stays in the client");
    expect(html).not.toContain("It is removed from your download client.");
  });

  test("with no client enabled, the bulk actions that need one are disabled", async () => {
    const queue = boot();
    disable(queue);

    const html = await queue.page();

    for (const value of ["pause", "resume", "retry"]) {
      expect(html).toMatch(new RegExp(`<option(?=[^>]*value="${value}")(?=[^>]*\\sdisabled)`, "u"));
    }
    expect(html).not.toMatch(/<option(?=[^>]*value="remove")(?=[^>]*\sdisabled[\s>])/u);
    expect(html).toContain("Their download client is disabled, so they stay in the client. Remove them there.");
    expect(html).not.toMatch(/<option(?=[^>]*value="")(?=[^>]*data-confirm)/u);
    expect(html).toMatch(/<button(?=[^>]*\sdisabled)(?=[^>]*no-client-reason)[^>]*>\s*Pause/u);
  });

  test("a removal leaves the torrent in the client and says so", async () => {
    const queue = boot();
    disable(queue);

    const message = await queue.press("delete");

    expect(message).toContain("is disabled, so it stays in the client");
    expect(message).not.toContain("could not be reached");
    expect(queue.client.torrents.size).toBe(1);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");

    await queue.undo();

    expect(queue.downloads.findDownload(queue.id)?.status).toBe("downloading");
    expect(queue.client.added).toEqual([]);
  });

  test("undo of an earlier removal explains why it cannot add the torrent", async () => {
    const queue = boot();
    await queue.press("delete");
    disable(queue);

    const message = await queue.undo();

    expect(message).toContain("stays removed: its download client is disabled.");
    expect(message).toContain("Try again");
    expect(queue.client.added).toEqual([]);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("deleted");

    queue.db.run("UPDATE download_clients SET enabled = 1");
    await queue.undo();
    expect(queue.downloads.findDownload(queue.id)?.status).toBe("downloading");
  });

  test.each([
    { action: "pause", before: "downloading", after: "paused" },
    { action: "resume", before: "paused", after: "downloading" },
  ] as const)("undo of an earlier $action explains itself", async ({ action, before, after }) => {
    const queue = boot(before);
    await queue.press(action);
    disable(queue);

    const message = await queue.undo();

    expect(message).toContain(`stays ${after === "paused" ? "paused" : "resumed"}: its download client is disabled.`);
    expect(queue.downloads.findDownload(queue.id)?.status).toBe(after);
  });

  test.each([
    { action: "pause", status: "downloading", said: "did not change" },
    { action: "remove", status: "downloading", said: "stayed in the client" },
  ] as const)("bulk $action says so", async ({ action, status, said }) => {
    const queue = boot(status);
    disable(queue);

    const message = await queue.bulk(action);

    expect(message).toContain(said);
    expect(message).toContain("disabled");
    expect(message).not.toContain("could not be reached");
    expect(queue.client.torrents.size).toBe(1);
  });
});

test("undo of a pause leaves a download alone that was imported meanwhile", async () => {
  const queue = boot();
  await queue.press("pause");
  queue.downloads.updateDownload(queue.id, { status: "imported" });

  expect(await queue.undo()).toContain("has been imported since");
  expect(queue.downloads.findDownload(queue.id)?.status).toBe("imported");
  expect(queue.client.resumed).toEqual([]);
});
