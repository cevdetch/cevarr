import { afterEach, describe, expect, test } from "bun:test";
import type { SilentClient } from "../../src/core/downloads/client-health";
import { createVersionsRepository } from "../../src/core/library/versions";
import { eventsKey } from "../../src/core/notifications/settings";
import { healthJob } from "../../src/core/notifications/health";
import type { Notification } from "../../src/core/notifications/types";
import type { ModuleContext } from "../../src/core/modules";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { sendTo, startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";
import { bootRequests } from "../fixtures/requests";

const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  await Promise.all(receivers.splice(0).map(async (receiver) => receiver.stop()));
});

function receive(app: LibraryApp): Receiver {
  const receiver = startReceiver();
  apps.push(app);
  receivers.push(receiver);
  sendTo(app.settings, receiver.url);
  return receiver;
}

async function firstBody(receiver: Receiver): Promise<unknown> {
  const [first] = await receiver.arrived(1);
  return first?.body;
}

function addFailed(app: LibraryApp): number {
  const client = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://localhost:1",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const { id } = app.downloads.createDownload({
    itemId: app.addMovie("Film"),
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: "Film.2020.1080p-GROUP",
    clientId: "1",
    category: "movies",
    status: "failed",
    size: 0,
  });
  app.downloads.updateDownload(id, { error: "No seeders" });
  return id;
}

function silent(minutes: number): SilentClient {
  const firstFailure = new Date(Date.now() - minutes * 60_000).toISOString();
  return { id: 1, name: "SABnzbd", firstFailure, lastAnswer: null, reason: "unreachable" };
}

/** Runs the job with these clients silent, and gives the words it sent. */
async function look(app: LibraryApp, clients: readonly SilentClient[], wanted = true): Promise<string[]> {
  const told: string[] = [];
  const tell = ({ message }: Notification): void => {
    told.push(message);
  };
  const job = healthJob({ tell, wants: (): boolean => wanted }, ["movies"]);
  const downloadsService = { ...app.downloadsService, silentClients: (): readonly SilentClient[] => clients };
  await job.handler({ ...app, downloadsService } as unknown as ModuleContext);
  return told;
}

describe("a request", () => {
  test("names the member and the title", async () => {
    const { app, sam } = await bootRequests();
    const receiver = receive(app);
    await sam.ask("movies", "12");

    expect(await firstBody(receiver)).toEqual({
      event: "request",
      title: "sam asks for Alien Two (1979)",
      message: "Movie. It waits for you under Requests.",
    });
  });

  test("says when it needs no approval", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    app.publish("request.made", { library: "tv", title: "Show", year: null, member: "sam", approved: true });

    expect(await firstBody(receiver)).toEqual({
      event: "request",
      title: "sam asks for Show",
      message: "TV. It is approved already.",
    });
  });

  test("is told once, not when it is asked for again", async () => {
    const { app, sam } = await bootRequests();
    const receiver = receive(app);
    await sam.ask("movies", "12");
    await receiver.arrived(1);
    await sam.ask("movies", "12");
    await Bun.sleep(40);

    expect(receiver.received).toHaveLength(1);
  });
});

describe("a problem report", () => {
  test("notifies the admin with scope, reason and sanitized note, and gathers multiple reports", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    app.publish("problem.reported", {
      library: "tv",
      title: "Alien Show",
      year: 2025,
      seasonNumber: 1,
      episodeNumber: 2,
      reason: "audio",
      note: "Line one\nLine two\twith control\u0007",
      member: "sam",
    });

    expect(await firstBody(receiver)).toEqual({
      event: "report",
      title: "sam reported a problem with Alien Show (2025) (S01E02)",
      message: "TV. Wrong audio language.\nLine one Line two with control",
    });

    // Specials and whole-season scopes format cleanly without trailing blank lines when note is empty.
    receiver.received.length = 0;
    app.publish("problem.reported", {
      library: "tv",
      title: "Alien Show",
      year: null,
      seasonNumber: 0,
      episodeNumber: null,
      reason: "subtitles",
      note: "",
      member: "sam",
    });
    app.publish("problem.reported", {
      library: "movies",
      title: "Alien Two",
      year: 1979,
      seasonNumber: null,
      episodeNumber: null,
      reason: "quality",
      note: "",
      member: "kim",
    });
    const [batched] = await receiver.arrived(1);
    expect(batched?.body).toEqual({
      event: "report",
      title: "2 problem reports",
      message: "sam reported a problem with Alien Show (Specials)\nkim reported a problem with Alien Two (1979)",
    });
  });

  test("respects the separate report event toggle independently from request notifications", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    // Mute requests, keep reports -> report still arrives.
    app.settings.set(eventsKey("webhook"), "report");
    app.publish("request.made", { library: "movies", title: "Film", year: 2020, member: "sam", approved: true });
    app.publish("problem.reported", {
      library: "movies",
      title: "Film",
      year: 2020,
      seasonNumber: null,
      episodeNumber: null,
      reason: "wrong_title",
      note: "Different movie",
      member: "sam",
    });
    const [only] = await receiver.arrived(1);
    await Bun.sleep(40);
    expect(receiver.received).toHaveLength(1);
    expect(only?.body).toEqual({
      event: "report",
      title: "sam reported a problem with Film (2020)",
      message: "Movie. Wrong title.\nDifferent movie",
    });

    // Mute reports, keep requests -> report does not arrive.
    receiver.received.length = 0;
    app.settings.set(eventsKey("webhook"), "request");
    app.publish("problem.reported", {
      library: "movies",
      title: "Film",
      year: 2020,
      seasonNumber: null,
      episodeNumber: null,
      reason: "other",
      note: "Ignored",
      member: "sam",
    });
    await Bun.sleep(40);
    expect(receiver.received).toEqual([]);
  });
});

describe("an import", () => {
  test("names the episodes and the quality", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    const seriesId = app.addSeries("Show");
    const seasonId = app.addSeason(seriesId, 1);
    const episodes = [1, 2].map((number) => app.addEpisode({ seriesId, seasonId, number }));
    const fileId = app.addFile(seriesId, "Show.S01E01E02.mkv", { episodes });
    app.db.run("UPDATE media_files SET quality = '1080p' WHERE id = ?", [fileId]);
    app.publish("import.finished", {
      itemId: seriesId,
      mediaFileIds: [fileId],
      removedPaths: ["/old.mkv"],
      sourcePath: "",
      sources: [],
    });

    expect(await firstBody(receiver)).toEqual({
      event: "import",
      title: "Show (2020) is in the library",
      message: "S01E01, S01E02\n1080p\nIt takes the place of an older file.",
    });
  });
});

describe("a download", () => {
  test("that failed for good gives the reason and the release", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    app.publish("download.failed", { downloadId: addFailed(app) });

    expect(await firstBody(receiver)).toEqual({
      event: "failure",
      title: "Download failed: Film (2020)",
      message: "No seeders\nRelease: Film.2020.1080p-GROUP",
    });
  });

  test("that is not imported gives the reason", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    app.publish("import.blocked", { downloadId: addFailed(app), reason: "No importable video files" });

    expect(await firstBody(receiver)).toEqual({
      event: "failure",
      title: "Not imported: Film (2020)",
      message: "No importable video files\nRelease: Film.2020.1080p-GROUP",
    });
  });
});

describe("a further version of a title", () => {
  test("is named in what is told about its files and downloads", async () => {
    const app = await bootLibraryApp();
    const receiver = receive(app);
    const downloadId = addFailed(app);
    const itemId = app.downloads.findDownload(downloadId)?.itemId ?? 0;
    const { id } = createVersionsRepository(app.db).add({ itemId, name: "4K", qualityProfileId: null });
    app.db.run("UPDATE downloads SET version_id = ? WHERE id = ?", [id, downloadId]);
    const fileId = app.addFile(itemId, "Film - 4K.mkv");
    app.db.run("UPDATE media_files SET version_id = ? WHERE id = ?", [id, fileId]);

    app.publish("import.finished", { itemId, mediaFileIds: [fileId], removedPaths: [], sourcePath: "", sources: [] });
    app.publish("download.failed", { downloadId });

    const told = await receiver.arrived(2);
    expect(told.map(({ body }) => (body as { message: string }).message).toSorted()).toEqual([
      "No seeders\nVersion: 4K\nRelease: Film.2020.1080p-GROUP",
      "Version: 4K\n1080p WEB-DL",
    ]);
  });
});

describe("the look for problems", () => {
  test("tells of a problem once, and again when it comes back", async () => {
    const app = await bootLibraryApp();
    apps.push(app);
    const words = ["Download client SABnzbd does not answer."];

    expect(await look(app, [silent(11)])).toEqual(words);
    expect(await look(app, [silent(20)])).toEqual([]);
    expect(await look(app, [])).toEqual([]);
    expect(await look(app, [silent(11)])).toEqual(words);
  });

  test("leaves out a client that is only silent for a moment", async () => {
    const app = await bootLibraryApp();
    apps.push(app);

    expect(await look(app, [silent(9)])).toEqual([]);
  });

  test("names an indexer that fails twice, and a folder in use that is gone", async () => {
    const app = await bootLibraryApp();
    apps.push(app);
    const { id } = app.indexers.add({
      name: "Finder",
      url: "http://localhost:1",
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    app.db.run("UPDATE indexers SET consecutive_failures = 2 WHERE id = ?", [id]);
    const absent = [
      { module: "movies", path: "/media/movies", files: 2 },
      { module: "tv", path: "/media/tv", files: 2 },
    ];
    app.insert("job_runs", {
      job_name: "library.files",
      status: "success",
      started_at: "2026-01-01",
      created_at: "2026-01-01",
      stats: JSON.stringify({ absent }),
    });

    expect(await look(app, [])).toEqual([
      "Indexer Finder keeps failing its test.\nThe files in /media/movies cannot be found. Check that its disk is connected.",
    ]);
  });

  test("works out nothing while no channel wants it", async () => {
    const app = await bootLibraryApp();
    apps.push(app);

    expect(await look(app, [silent(60)], false)).toEqual([]);
    expect(await look(app, [silent(60)])).toHaveLength(1);
  });
});
