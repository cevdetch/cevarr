/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/core/app";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import { createLogger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { APP_SETTINGS, createSettingsService } from "../../src/core/settings";
import type { SettingsService } from "../../src/core/settings";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testDownloadsService } from "../fixtures/downloads-service";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const KEY = "jackett-secret-key";
const databases: TestDatabase[] = [];
const servers: { readonly stop: (closeActive?: boolean) => Promise<void> }[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) {
    database.close();
  }
  await Promise.all(servers.splice(0).map(async (server) => server.stop(true)));
});

/** A Jackett with one tracker, which checks the key as the real one does. */
function fakeJackett(): string {
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname !== "/api/v2.0/indexers/all/results/torznab/api") {
        return new Response("", { status: 404 });
      }
      return new Response(
        searchParams.get("apikey") === KEY && searchParams.get("t") === "indexers"
          ? '<indexers><indexer id="1337x" configured="true"><title>1337x</title></indexer></indexers>'
          : '<error code="100" description="Invalid API Key" />',
      );
    },
  });
  servers.push(server);
  return `http://localhost:${String(server.port)}`;
}

function boot(): {
  readonly settings: SettingsService;
  readonly indexers: IndexerRegistry;
  readonly post: (path: string, fields: Readonly<Record<string, string>>) => Promise<string>;
  readonly page: () => Promise<string>;
} {
  const database = createTestDatabase("cevarr-source-page-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService: testDownloadsService(db, settings, logger),
      metadata: {} as never,
    }),
  );
  return {
    settings,
    indexers: createIndexerRegistry(db, logger, settings),
    /** The message the admin gets. */
    post: async (path, fields) => {
      const response = await app.handle(
        new Request(`http://localhost${path}`, {
          method: "POST",
          body: new URLSearchParams(fields),
        }),
      );
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/settings?section=indexers");
      return decodeURIComponent(response.headers.get("set-cookie") ?? "");
    },
    page: async () => {
      const response = await app.handle(new Request("http://localhost/settings?section=indexers"));
      return response.text();
    },
  };
}

describe("indexer source settings", () => {
  test("syncs with the connection as typed and lists the trackers", async () => {
    const { post, page, settings, indexers } = boot();
    const url = fakeJackett();

    const message = await post("/settings/indexers/sources/jackett/sync", { url: `${url}/`, apiKey: KEY });

    expect(message).toContain("Jackett sync: 1 added, 0 updated, 0 unchanged.");
    expect(settings.get("indexers.jackettUrl")).toBe(url);
    expect(indexers.list().map((row) => row.url)).toEqual([`${url}/api/v2.0/indexers/1337x/results/torznab/api`]);
    const html = await page();
    expect(html).toContain("Jackett tracker");
    expect(html).not.toContain(KEY);

    // The page sends the key back blank.
    expect(await post("/settings/indexers/sources/jackett/sync", { url, apiKey: "" })).toContain(
      "0 added, 0 updated, 1 unchanged",
    );
    expect(indexers.list()).toHaveLength(1);
  });

  test("points out an aggregate feed that is still enabled", async () => {
    const { post, indexers } = boot();
    const url = fakeJackett();
    indexers.add({
      name: "Everything",
      url: `${url}/api/v2.0/indexers/all/results/torznab/api`,
      apiKey: KEY,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });

    const message = await post("/settings/indexers/sources/jackett/sync", { url, apiKey: KEY });

    expect(message).toContain("Everything");
    expect(message).toContain("still searches all trackers at once");
  });

  test("shows why a sync failed", async () => {
    const { post, indexers } = boot();
    const message = await post("/settings/indexers/sources/jackett/sync", {
      url: fakeJackett(),
      apiKey: "wrong",
    });
    expect(message).toContain("Jackett answered: Invalid API Key.");
    expect(indexers.list()).toEqual([]);
  });

  test("saves the connection without syncing and refuses an unusable URL", async () => {
    const { post, settings, indexers } = boot();
    const url = fakeJackett();

    expect(await post("/settings/indexers/sources/jackett", { url, apiKey: KEY })).toContain("Jackett settings saved.");
    expect(indexers.list()).toEqual([]);

    expect(await post("/settings/indexers/sources/jackett", { url: "ftp://jackett", apiKey: "" })).toContain(
      "Enter the Jackett URL like",
    );
    expect(settings.get("indexers.jackettUrl")).toBe(url);

    await post("/settings/indexers/sources/jackett", { url: "", apiKey: "" });
    expect(settings.get("indexers.jackettUrl")).toBe("");
    expect(settings.getSecret("indexers.jackettApiKey")).toBe(KEY);
  });

  test("removes a source with its indexers and leaves the others", async () => {
    const { post, page, settings, indexers } = boot();
    const url = fakeJackett();
    await post("/settings/indexers/sources/jackett/sync", { url, apiKey: KEY });
    indexers.add({
      name: "Own",
      url: "http://elsewhere/api",
      apiKey: KEY,
      protocol: "torrent",
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    expect(await page()).toContain("Remove Jackett");

    expect(await post("/settings/indexers/sources/jackett/remove", {})).toContain("Jackett removed, with 1 indexer.");

    expect(indexers.list().map(({ name }) => name)).toEqual(["Own"]);
    expect(settings.get("indexers.jackettUrl")).toBe("");
    expect(settings.getSecret("indexers.jackettApiKey")).toBe("");
    expect(await page()).not.toContain("Remove Jackett");
  });

  test("syncs from Prowlarr and says what it left out", async () => {
    const { post, page, settings, indexers } = boot();
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/api/v1/indexer" && request.headers.get("x-api-key") === KEY
          ? Response.json([
              { id: 1, name: "Torrent site", enable: true, protocol: "torrent" },
              { id: 2, name: "Usenet site", enable: true, protocol: "usenet" },
            ])
          : new Response("", { status: 401 }),
    });
    servers.push(server);
    const url = `http://localhost:${String(server.port)}`;

    expect(await post("/settings/indexers/sources/prowlarr/sync", { url, apiKey: "wrong" })).toContain(
      "Prowlarr did not accept the API key.",
    );
    const message = await post("/settings/indexers/sources/prowlarr/sync", { url, apiKey: KEY });

    expect(message).toContain("Prowlarr sync: 1 added, 0 updated, 0 unchanged. 1 for usenet left out");
    expect(settings.get("indexers.prowlarrUrl")).toBe(url);
    const html = await page();
    expect(html).toContain("Prowlarr indexer");
    expect(html).not.toContain(KEY);

    const [row] = indexers.list();
    indexers.update(row?.id ?? 0, { protocol: "usenet" });
    expect(await page()).toContain("usenet, not searched");
  });
});
