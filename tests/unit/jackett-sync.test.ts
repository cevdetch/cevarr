import { afterEach, describe, expect, test } from "bun:test";
import { JACKETT } from "../../src/core/indexers/jackett";
import { enabledAggregateRow, sourceRows, sourceSyncJob, syncIndexers } from "../../src/core/indexers/source-sync";
import type { SourceSyncDeps } from "../../src/core/indexers/source-sync";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createLogger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { APP_SETTINGS, createSettingsService } from "../../src/core/settings";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const KEY = "jackett-secret-key";
const FEEDS = "http://jackett:9117/api/v2.0/indexers";

function feed(id: string): string {
  return `${FEEDS}/${id}/results/torznab/api`;
}

/** The shape of Jackett's answer to t=indexers. */
const TRACKERS = `<?xml version="1.0" encoding="UTF-8"?>
<indexers>
  <indexer id="1337x" configured="true">
    <title>1337x</title>
    <description>A public site</description>
    <link>https://1337x.to/</link>
    <language>en-US</language>
    <type>public</type>
    <caps><server title="Jackett" /><searching><search available="yes" /></searching></caps>
  </indexer>
  <indexer id="rutracker" configured="true"><title>RuTracker &amp; more</title></indexer>
  <indexer id="unused" configured="false"><title>Unused</title></indexer>
</indexers>`;

interface Harness extends SourceSyncDeps {
  readonly requests: string[];
  readonly logs: string[];
  answer: () => Response;
}

function boot(url = "http://jackett:9117", apiKey = KEY): Harness {
  const database = createTestDatabase("cevarr-jackett-");
  databases.push(database);
  runMigrations(database.db, loadCoreMigrations());
  const logs: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => {
      logs.push(line);
    },
  });
  const settings = createSettingsService(database.db, APP_SETTINGS);
  settings.set("indexers.jackettUrl", url);
  settings.set("indexers.jackettApiKey", apiKey);
  const requests: string[] = [];
  const harness: Harness = {
    indexers: createIndexerRegistry(database.db, logger, settings),
    settings,
    logger,
    requests,
    logs,
    answer: () => new Response(TRACKERS),
    fetch: async (address) => {
      requests.push(address);
      return harness.answer();
    },
  };
  return harness;
}

describe("jackett sync", () => {
  test("adds one indexer per configured tracker", async () => {
    const jackett = boot("http://jackett:9117/");

    expect(await syncIndexers(JACKETT, jackett)).toEqual({
      ok: true,
      added: 2,
      updated: 0,
      skipped: 0,
    });

    expect(jackett.requests).toEqual([`${feed("all")}?apikey=${KEY}&t=indexers&configured=true`]);
    const rows = jackett.indexers.list();
    expect(
      rows.map(({ name, url, apiKey, enabled, mediaScope }) => ({
        name,
        url,
        apiKey,
        enabled,
        mediaScope,
      })),
    ).toEqual([
      { name: "1337x", url: feed("1337x"), apiKey: KEY, enabled: true, mediaScope: "both" },
      {
        name: "RuTracker & more",
        url: feed("rutracker"),
        apiKey: KEY,
        enabled: true,
        mediaScope: "both",
      },
    ]);
  });

  test("a second sync changes nothing", async () => {
    const jackett = boot();
    await syncIndexers(JACKETT, jackett);
    const before = jackett.indexers.list();

    expect(await syncIndexers(JACKETT, jackett)).toEqual({
      ok: true,
      added: 0,
      updated: 0,
      skipped: 2,
    });
    expect(jackett.indexers.list()).toEqual(before);
  });

  test("keeps an indexer as the admin set it up and passes on a new key", async () => {
    const jackett = boot();
    // As copied from the Jackett dashboard.
    const own = jackett.indexers.add({
      name: "My tracker",
      url: `${FEEDS}/1337x/results/torznab/`,
      apiKey: "old-key",
      enabled: false,
      priority: 7,
      mediaScope: "tv",
      rateLimitMs: 500,
    });

    expect(await syncIndexers(JACKETT, jackett)).toEqual({
      ok: true,
      added: 1,
      updated: 1,
      skipped: 0,
    });
    expect(jackett.indexers.findById(own.id)).toEqual({
      ...own,
      apiKey: KEY,
      updatedAt: expect.any(String) as unknown as string,
    });
  });

  test("tells the tracker feeds from the aggregate and other indexers", async () => {
    const jackett = boot();
    await syncIndexers(JACKETT, jackett);
    const input = { apiKey: null, enabled: true, priority: 0, rateLimitMs: 0 } as const;
    jackett.indexers.add({ ...input, name: "Other", url: "http://other/api", mediaScope: "both" });
    const all = jackett.indexers.add({
      ...input,
      name: "Jackett",
      url: `${FEEDS}/all/results/torznab/`,
      mediaScope: "both",
    });

    const rows = jackett.indexers.list();
    expect(sourceRows(JACKETT, rows, jackett.settings).map(({ name }) => name)).toEqual(["1337x", "RuTracker & more"]);
    expect(enabledAggregateRow(JACKETT, rows, jackett.settings)?.id).toBe(all.id);
    jackett.indexers.update(all.id, { enabled: false });
    expect(enabledAggregateRow(JACKETT, jackett.indexers.list(), jackett.settings)).toBeUndefined();
  });

  test.each([
    [
      "a wrong key",
      (): Response => new Response('<error code="100" description="Invalid API Key" />'),
      "Jackett answered: Invalid API Key.",
    ],
    [
      "a page instead of the list",
      (): Response => new Response("<!DOCTYPE html><html><body>Login</body></html>"),
      "The answer is not a list of trackers. Check the Jackett URL.",
    ],
    ["a failing server", (): Response => new Response("", { status: 502 }), "Jackett answered with status 502."],
    [
      "no connection",
      (): Response => {
        throw new Error("connection refused");
      },
      "Jackett could not be reached. Check the URL and that it is running.",
    ],
  ])("says what is wrong with %s and adds nothing", async (_name, answer, error) => {
    const jackett = boot();
    jackett.answer = answer;

    expect(await syncIndexers(JACKETT, jackett)).toEqual({ ok: false, error });
    expect(jackett.indexers.list()).toEqual([]);
    expect(jackett.logs.join("\n")).toContain("jackett sync failed");
    expect(jackett.logs.join("\n")).not.toContain(KEY);
  });

  test.each([
    ["URL", "", KEY],
    ["key", "http://jackett:9117", ""],
  ])("asks nothing without a %s", async (_name, url, apiKey) => {
    const jackett = boot(url, apiKey);
    expect(await syncIndexers(JACKETT, jackett)).toEqual({
      ok: false,
      error: "Enter the Jackett URL and API key first.",
    });
    expect(await sourceSyncJob(JACKETT, jackett)).toEqual({});
    expect(jackett.requests).toEqual([]);
  });

  test("a failed daily sync fails the run", async () => {
    const jackett = boot();
    expect(await sourceSyncJob(JACKETT, jackett)).toEqual({ added: 2, updated: 0, skipped: 0 });
    jackett.answer = (): Response => new Response("", { status: 500 });
    await expect(sourceSyncJob(JACKETT, jackett)).rejects.toThrow("Jackett answered with status 500.");
  });
});
