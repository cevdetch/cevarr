/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../../src/core/app";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { withShellRoutes } from "../../src/ui/routes";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
import { addSeries } from "../fixtures/series";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function shellApp(): {
  app: ReturnType<typeof createApp>;
  db: Database;
} {
  const { db } = createTestDatabase("cevarr-settings-housekeeping-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.language", default: "en-US" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  const logger = quietLogger();
  const downloadsService = testDownloadsService(db, settings, logger);
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(withShellRoutes(app, { db, logger, settings, downloadsService, metadata: {} as never }));
  return { app, db };
}

async function postForm(
  app: ReturnType<typeof createApp>,
  path: string,
  fields: Record<string, string>,
): Promise<Response> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value);
  }
  return app.handle(new Request(`http://localhost${path}`, { method: "POST", body: form }));
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`));
}

function addWantedMovie(db: Database, providerId: string): number {
  const library = createLibraryRepository(db);
  return library.upsertItem({
    module: "movies",
    type: "movie",
    title: `Movie ${providerId}`,
    sortTitle: `Movie ${providerId}`,
    year: 2024,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId,
    monitor: true,
    rootFolderId: null,
    folderPath: `/data/media/movies/${providerId}`,
  }).id;
}

describe("settings housekeeping (blocklist prune / unmonitor wanted)", () => {
  test("unmonitoring what is wanted sits on the wanted list, not with the blocked releases", async () => {
    const { app } = shellApp();
    const response = await getHtml(app, "/settings?section=blocklist");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/settings/blocklist/prune"');
    expect(html).not.toContain('action="/settings/library/unmonitor-wanted"');
  });

  test("the metadata language is saved, and only one TMDB knows", async () => {
    const { app } = shellApp();
    const fields = { key: "metadata.language", value: "de-DE" };
    const saved = await postForm(app, "/settings", fields);
    const refused = await postForm(app, "/settings", { ...fields, value: "UTC" });
    expect([saved.status, refused.status]).toEqual([303, 400]);
    const page = await getHtml(app, "/settings?section=metadata");
    expect(await page.text()).toMatch(/<option value="de-DE" selected/u);
  });

  test("the blocklist prune form asks first", async () => {
    const { app } = shellApp();
    const response = await getHtml(app, "/settings?section=blocklist");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-confirm="Unblock releases blocked more than {days} ago?"');
    expect(html).toContain(
      'data-confirm-detail="They can be grabbed again. This cannot be undone."',
    );
    expect(html).toContain('data-confirm-unit="day"');
    expect(html).toContain("Unblock old releases");
    expect(html).not.toContain("Prune");
  });

  test("unmonitoring returns to the wanted list it was pressed on", async () => {
    const { app } = shellApp();
    const presses: readonly Record<string, string>[] = [
      { module: "both", from: "tv" },
      { module: "music" },
      { module: "both", from: "//x" },
    ];
    const locations = await Promise.all(
      presses.map(async (fields) => {
        const response = await postForm(app, "/settings/library/unmonitor-wanted", fields);
        return response.headers.get("location");
      }),
    );

    expect(locations).toEqual([
      "/tv?filter=wanted",
      "/music?filter=wanted",
      "/movies?filter=wanted",
    ]);
  });

  test("POST /settings/blocklist/prune removes entries older than the given days", async () => {
    const { app, db } = shellApp();
    const releases = createReleasesRepository(db);
    releases.addToBlocklist({
      itemId: null,
      releaseTitle: "Old.Release",
      indexerId: null,
      reason: "Failed",
    });
    releases.addToBlocklist({
      itemId: null,
      releaseTitle: "Recent.Release",
      indexerId: null,
      reason: "Failed",
    });
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE blocklist SET created_at = ? WHERE release_title = ?").run(
      old,
      "Old.Release",
    );

    const response = await postForm(app, "/settings/blocklist/prune", { days: "30" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("/settings?section=blocklist");
    expect(releases.listBlocklist().map((entry) => entry.release_title)).toEqual([
      "Recent.Release",
    ]);
  });

  test("POST /settings/blocklist/prune with invalid days removes nothing", async () => {
    const { app, db } = shellApp();
    const releases = createReleasesRepository(db);
    releases.addToBlocklist({
      itemId: null,
      releaseTitle: "Kept.Release",
      indexerId: null,
      reason: "Failed",
    });

    const response = await postForm(app, "/settings/blocklist/prune", { days: "not-a-number" });
    expect(response.status).toBe(303);
    expect(releases.isBlocklisted("Kept.Release")).toBe(true);
  });

  test("unmonitoring what is wanted leaves series monitored, and undo restores exactly it", async () => {
    const { app, db } = shellApp();
    const library = createLibraryRepository(db);
    const movieId = addWantedMovie(db, "hk-movie");
    const series = addSeries(library, "Show", ["2020-01-01", "2020-01-08", "2999-01-01"]);
    const [first = 0, second = 0, future = 0] = series.episodeIds;
    library.updateEpisodeMonitor(second, false);
    const monitored = (): readonly number[] =>
      library
        .findEpisodesBySeries(series.id)
        .filter((episode) => episode.monitored)
        .map((episode) => episode.id);

    const response = await postForm(app, "/settings/library/unmonitor-wanted", { module: "both" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/movies?filter=wanted");
    const flash = decodeURIComponent(response.headers.get("set-cookie") ?? "");
    expect(flash).toContain("Unmonitored 1 wanted item and 1 wanted episode.");
    expect(library.findItemById(movieId)?.monitor).toBe(false);
    expect(library.findItemById(series.id)?.monitor).toBe(true);
    expect(monitored()).toEqual([future]);

    const undo = /\/undo\/[\w-]+/u.exec(flash)?.[0] ?? "";
    await postForm(app, undo, {});
    expect(library.findItemById(movieId)?.monitor).toBe(true);
    expect(monitored()).toEqual([first, future]);
  });

  test("POST /settings/library/unmonitor-wanted scopes to the chosen module", async () => {
    const { app, db } = shellApp();
    const library = createLibraryRepository(db);
    const movieId = addWantedMovie(db, "hk-scope-movie");
    const series = addSeries(library, "Scoped", ["2020-01-01"]);

    await postForm(app, "/settings/library/unmonitor-wanted", { module: "tv" });
    expect(library.findEpisodesBySeries(series.id)[0]?.monitored).toBe(false);
    expect(library.findItemById(movieId)?.monitor).toBe(true);
  });

  test("delete forms render data-confirm", async () => {
    const { app, db } = shellApp();
    const library = createLibraryRepository(db);
    library.addRootFolder("movies", "/data/media/movies");
    const response = await getHtml(app, "/settings?section=root-folders");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-confirm="Remove root folder /data/media/movies?"');
  });

  test("GET /settings/download-clients/1/edit names the client being edited", async () => {
    const { app, db } = shellApp();
    createDownloadRepository(db).createDownloadClient({
      name: "Test Client",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const response = await getHtml(app, "/settings/download-clients/1/edit");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/<h2 class="card__title">\s*Edit Test Client/u);
  });

  test("a key saved blank keeps the stored one", async () => {
    const { app, db } = shellApp();
    const key = "metadata.tmdbApiKey";
    await postForm(app, "/settings", { key, value: "stored-key" });

    const response = await postForm(app, "/settings", { key, value: " " });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Nothing to save");
    expect(db.query("SELECT value FROM settings WHERE key = ?").get(key)).toEqual({
      value: "stored-key",
    });
  });
});

describe("removing a download client", () => {
  test("one with downloads stays, and one without goes", async () => {
    const { app, db } = shellApp();
    const downloads = createDownloadRepository(db);
    const [used, unused] = ["Used", "Unused"].map(
      (name) =>
        downloads.createDownloadClient({
          name,
          type: "qbittorrent",
          baseUrl: "http://client.test",
          username: "",
          password: "",
          categoryMap: [],
          pathMapping: [],
          enabled: true,
        }).id,
    );
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: used ?? 0,
      releaseTitle: "Finished Release",
      clientId: "hash",
      category: "cevarr",
      status: "imported",
      size: 1,
    });
    const remove = async (id = 0): Promise<string> => {
      const response = await postForm(app, `/settings/download-clients/${String(id)}/delete`, {});
      expect(response.status).toBe(303);
      return decodeURIComponent(response.headers.get("set-cookie") ?? "");
    };

    const refused = await remove(used);
    const removed = await remove(unused);

    expect(refused).toContain("Keep it disabled instead.");
    expect(refused).not.toContain("/undo/");
    expect(removed).toContain("Download client removed.");
    expect(downloads.listDownloadClients().map((client) => client.name)).toEqual(["Used"]);
  });
});
