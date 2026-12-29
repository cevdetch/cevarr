import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setMemberEnabled } from "../../src/core/auth/members";
import { topicOf } from "../../src/core/notifications/members";
import { fieldKey } from "../../src/core/notifications/settings";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import type { LibraryApp } from "../fixtures/library-app";
import { startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";
import { bootRequests, setNumber } from "../fixtures/requests";
import type { RequestsApp } from "../fixtures/requests";

const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];
const clients: FakeClient[] = [];
const folders: TestDatabase[] = [];

afterEach(async () => {
  for (const { close } of [...apps.splice(0), ...folders.splice(0)]) {
    close();
  }
  await Promise.all([...receivers.splice(0), ...clients.splice(0)].map(async (server) => server.stop()));
});

interface Setup extends RequestsApp {
  readonly receiver: Receiver;
}

/** The admin entered the server alone, without a topic. */
async function boot(): Promise<Setup> {
  const started = await bootRequests();
  const receiver = startReceiver();
  apps.push(started.app);
  receivers.push(receiver);
  started.app.settings.set(fieldKey("ntfy", "server"), receiver.url);
  return { ...started, receiver };
}

function finish(app: LibraryApp, itemId: number): void {
  app.publish("import.finished", { itemId, mediaFileIds: [], removedPaths: [], sourcePath: "", sources: [] });
}

/** Puts the movie with a file in the library and says so, as an import does. */
function bring(app: LibraryApp, providerId: string): number {
  const itemId = app.addMovie("Alien");
  setNumber(app, itemId, providerId);
  app.addFile(itemId, `${providerId}.mkv`);
  finish(app, itemId);
  return itemId;
}

function ready(topic: string, title: string): unknown {
  return { topic, title: `${title} is ready`, message: "You asked for it.", tags: ["white_check_mark"] };
}

async function settle(): Promise<void> {
  await Bun.sleep(40);
}

describe("a member who asked for a title", () => {
  test("hears once that it is ready, and nobody else does", async () => {
    const { app, sam, kim, receiver } = await boot();
    expect(await sam.saveTopic("sam-1")).toContain("Saved.");
    await kim.saveTopic("kim-1");
    await sam.ask("movies", "12");
    const itemId = bring(app, "12");
    await receiver.arrived(1);
    // A better file takes the place of the first.
    finish(app, itemId);
    await settle();

    expect(receiver.received.map(({ body }) => body)).toEqual([ready("sam-1", "Alien Two (1979)")]);
  });

  test("hears of several titles in one message", async () => {
    const { app, sam, receiver } = await boot();
    await sam.saveTopic("sam-1");
    await sam.ask("movies", "12");
    await sam.ask("movies", "13");
    bring(app, "12");
    bring(app, "13");
    const [first] = await receiver.arrived(1);

    expect(first?.body).toMatchObject({
      title: "2 titles are ready",
      message: "Alien Two (1979) is ready\nAlien Three (1979) is ready",
    });
  });

  test("hears of a series when all that is out has arrived", async () => {
    const { app, sam, receiver } = await boot();
    await sam.saveTopic("sam-1");
    await sam.ask("tv", "11");
    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const seasonId = app.addSeason(seriesId, 1);
    const [one = 0, two = 0] = [1, 2].map((number) => app.addEpisode({ seriesId, seasonId, number }));
    app.addFile(seriesId, "S01E01.mkv", { episodes: [one] });
    finish(app, seriesId);
    await settle();
    expect(receiver.received).toEqual([]);

    app.addFile(seriesId, "S01E02.mkv", { episodes: [two] });
    finish(app, seriesId);
    const [first] = await receiver.arrived(1);
    expect(first?.body).toEqual(ready("sam-1", "Alien Show (2025)"));
  });

  test("hears nothing later of what was ready before there was a topic", async () => {
    const { app, sam, receiver } = await boot();
    await sam.ask("movies", "12");
    const itemId = bring(app, "12");
    await sam.saveTopic("sam-1");
    finish(app, itemId);
    await settle();

    expect(receiver.received).toEqual([]);
  });

  test("hears nothing with the account disabled, or without a server", async () => {
    const { app, sam, kim, receiver } = await boot();
    await sam.saveTopic("sam-1");
    await kim.saveTopic("kim-1");
    await sam.ask("movies", "12");
    await kim.ask("movies", "13");
    setMemberEnabled(app.db, sam.id, false);
    bring(app, "12");
    app.settings.set(fieldKey("ntfy", "server"), "");
    bring(app, "13");
    await settle();

    expect(receiver.received).toEqual([]);
  });

  test("hears of it when a download is imported", async () => {
    const { app, sam, receiver } = await boot();
    const files = createTestDatabase("cevarr-member-import-");
    folders.push(files);
    const client = startFakeClient();
    clients.push(client);
    const [root, source] = ["library", "finished"].map((name) => path.join(files.directory, name));
    if (root === undefined || source === undefined) {
      throw new Error("no folders");
    }
    mkdirSync(root);
    mkdirSync(source);
    writeFileSync(path.join(source, "Alien.Two.1979.1080p.BluRay.x264-GROUP.mkv"), "x".repeat(1024));
    await sam.saveTopic("sam-1");
    await sam.ask("movies", "12");
    const itemId = app.addMovie("Alien Two");
    setNumber(app, itemId, "12");
    app.library.updateItemRootFolder(itemId, app.library.addRootFolder("movies", root).id);
    app.db.run("UPDATE items SET folder_path = ? WHERE id = ?", [path.join(root, "Alien Two"), itemId]);
    const { id: downloadClientId } = app.downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: client.url,
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const { id } = app.downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId,
      releaseTitle: "Alien.Two.1979.1080p.BluRay.x264-GROUP",
      clientId: "1",
      category: "movies",
      status: "completed",
      size: 1024,
    });
    await app.downloadsService.importDownload(id, { sourcePath: source });
    const [first] = await receiver.arrived(1);

    expect(first?.body).toEqual(ready("sam-1", "Alien Two (1979)"));
  });
});

describe("the account page", () => {
  test("offers messages only once there is a server", async () => {
    const { app, sam, receiver } = await boot();
    const { html } = await app.get("/settings?section=notifications");
    expect(html).toContain("Members get their messages through this server.");
    expect(await sam.read("/account")).toContain(`on the server ${receiver.url}`);
    expect(await sam.read("/account")).toContain(String.raw`pattern="[A-Za-z0-9_\-]+"`);
    app.settings.set(fieldKey("ntfy", "server"), "");
    expect(await sam.read("/account")).not.toContain("Messages on your phone");
  });

  test.each(["https://a.example/x", "a/b", "x".repeat(65)])("refuses the topic %p", async (topic) => {
    const { app, sam } = await boot();
    await sam.saveTopic("sam-1");
    expect(await sam.saveTopic(topic)).toContain("Not saved.");
    expect(topicOf(app.db, sam.id)).toBe("sam-1");
  });

  test("ends the messages with an empty topic", async () => {
    const { app, sam } = await boot();
    await sam.saveTopic("sam-1");
    expect(await sam.saveTopic("")).toContain("You get no messages");
    expect(topicOf(app.db, sam.id)).toBeNull();
    expect(await sam.read("/account")).not.toContain("Send a test");
  });

  test("sends a test with the admin's token, and not one after the other", async () => {
    const { app, sam, kim, receiver } = await boot();
    app.settings.set(fieldKey("ntfy", "token"), "tk_1");
    expect(await sam.sendTest()).toContain("Enter a topic first.");
    await sam.saveTopic("sam-1");
    await kim.saveTopic("kim-1");
    expect(await sam.sendTest()).toContain("Test message sent.");
    expect(await sam.sendTest()).toContain("Wait half a minute");
    expect(await kim.sendTest()).toContain("Test message sent.");

    expect(receiver.received.map(({ authorization }) => authorization)).toEqual(["Bearer tk_1", "Bearer tk_1"]);
    expect(await sam.read("/account")).not.toContain("tk_1");
  });

  test("shows the member why a message was not sent, and not the admin", async () => {
    const { app, sam, receiver } = await boot();
    await sam.saveTopic("sam-1");
    receiver.answers.push(new Response("", { status: 403 }));
    expect(await sam.sendTest()).toContain("Not sent. ntfy: It did not accept the access token");
    expect(await sam.read("/account")).toContain("Last message not sent.");
    const { html } = await app.get("/settings?section=notifications");
    expect(html).not.toContain("Last message not sent.");
  });

  test("gives the admin no topic of this kind", async () => {
    const { app } = await boot();
    await app.post("/account/notifications", [["topic", "admin-1"]]);
    expect(app.db.query("SELECT username FROM users WHERE ntfy_topic IS NOT NULL").all()).toEqual([]);
  });
});
