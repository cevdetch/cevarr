import { afterEach, describe, expect, test } from "bun:test";
import { PROWLARR } from "../../src/core/indexers/prowlarr";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { sourceRows, sourceSyncJob, syncIndexers } from "../../src/core/indexers/source-sync";
import type { SourceSyncDeps } from "../../src/core/indexers/source-sync";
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

const KEY = "prowlarr-secret-key";
const BASE = "http://prowlarr:9696";

/** The fields Cevarr reads of Prowlarr's answer to /api/v1/indexer. */
const INDEXERS = [
  { id: 1, name: "1337x", enable: true, protocol: "torrent", priority: 25 },
  { id: 4, name: "NZB site", enable: true, protocol: "usenet", priority: 25 },
  { id: 12, name: "Switched off", enable: false, protocol: "torrent", priority: 25 },
];

interface Harness extends SourceSyncDeps {
  readonly requests: { readonly url: string; readonly key: string | undefined }[];
  readonly logs: string[];
  answer: () => Response;
}

function boot(url = BASE): Harness {
  const database = createTestDatabase("cevarr-prowlarr-");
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
  settings.set("indexers.prowlarrUrl", url);
  settings.set("indexers.prowlarrApiKey", KEY);
  const requests: Harness["requests"] = [];
  const harness: Harness = {
    indexers: createIndexerRegistry(database.db, logger, settings),
    settings,
    logger,
    requests,
    logs,
    answer: () => Response.json(INDEXERS),
    fetch: async (address, options) => {
      requests.push({ url: address, key: options?.headers["X-Api-Key"] });
      return harness.answer();
    },
  };
  return harness;
}

describe("prowlarr sync", () => {
  test("adds the enabled torrent indexers and counts the usenet ones it leaves out", async () => {
    const prowlarr = boot(`${BASE}/`);

    expect(await syncIndexers(PROWLARR, prowlarr)).toEqual({ ok: true, added: 1, updated: 0, skipped: 0, usenet: 1 });

    expect(prowlarr.requests).toEqual([{ url: `${BASE}/api/v1/indexer`, key: KEY }]);
    const [row, ...others] = prowlarr.indexers.list();
    expect(row).toMatchObject({ name: "1337x", url: `${BASE}/1/api`, apiKey: KEY, protocol: "torrent", enabled: true });
    expect(others).toEqual([]);
    expect(await sourceSyncJob(PROWLARR, prowlarr)).toEqual({ added: 0, updated: 0, skipped: 1, usenet: 1 });
  });

  test("stops searching a usenet indexer that was added by hand", async () => {
    const prowlarr = boot();
    const input = { apiKey: KEY, enabled: true, priority: 3, mediaScope: "both", rateLimitMs: 0 } as const;
    const own = prowlarr.indexers.add({ ...input, name: "Mine", url: `${BASE}/4/api/` });
    expect(prowlarr.indexers.enabled().map(({ name }) => name)).toEqual(["Mine"]);

    expect(await syncIndexers(PROWLARR, prowlarr)).toMatchObject({ added: 1, updated: 1 });

    expect(prowlarr.indexers.findById(own.id)).toMatchObject({ name: "Mine", priority: 3, protocol: "usenet" });
    expect(prowlarr.indexers.enabled().map(({ name }) => name)).toEqual(["1337x"]);
    // With another address it is another indexer.
    prowlarr.indexers.update(own.id, { url: "http://other/api" });
    expect(prowlarr.indexers.findById(own.id)?.protocol).toBe("torrent");
  });

  test("tells its own feeds from other indexers", () => {
    const prowlarr = boot();
    const input = { apiKey: null, enabled: true, priority: 0, mediaScope: "both", rateLimitMs: 0 } as const;
    for (const url of [`${BASE}/7/api`, `${BASE}/7a/api`, "http://other/7/api"]) {
      prowlarr.indexers.add({ ...input, name: url, url });
    }
    const rows = sourceRows(PROWLARR, prowlarr.indexers.list(), prowlarr.settings);
    expect(rows.map(({ url }) => url)).toEqual([`${BASE}/7/api`]);
  });

  test.each([
    ["a wrong key", (): Response => new Response("", { status: 401 }), "Prowlarr did not accept the API key."],
    [
      "a page instead of the list",
      (): Response => new Response("<!DOCTYPE html><html></html>"),
      "The answer is not a list of indexers. Check the Prowlarr URL.",
    ],
    ["a failing server", (): Response => new Response("", { status: 502 }), "Prowlarr answered with status 502."],
    [
      "no connection",
      (): Response => {
        throw new Error("connection refused");
      },
      "Prowlarr could not be reached. Check the URL and that it is running.",
    ],
  ])("says what is wrong with %s and adds nothing", async (_name, answer, error) => {
    const prowlarr = boot();
    prowlarr.answer = answer;

    expect(await syncIndexers(PROWLARR, prowlarr)).toEqual({ ok: false, error });
    expect(prowlarr.indexers.list()).toEqual([]);
    expect(prowlarr.logs.join("\n")).toContain("prowlarr sync failed");
    expect(prowlarr.logs.join("\n")).not.toContain(KEY);
  });

  test("asks nothing until it is set up", async () => {
    const prowlarr = boot("");
    expect(await sourceSyncJob(PROWLARR, prowlarr)).toEqual({});
    expect(prowlarr.requests).toEqual([]);
  });
});
