import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { runMigrations } from "../../src/core/migrations";
import { loadCoreMigrations } from "../fixtures/migrations";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerAdapter, IndexerCaps } from "../../src/core/indexers/types";
import { APP_SETTINGS, createSettingsService } from "../../src/core/settings";

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-indexers-");
  runMigrations(db, loadCoreMigrations());
  return db;
}

function testLogger(): {
  readonly debug: (message: string) => void;
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
} {
  return {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
}

function testSettings(): {
  get: (key: string) => string | undefined;
  set: (key: string, value: string) => void;
  getSecret: (key: string) => string | undefined;
  mask: (key: string) => string | undefined;
} {
  return {
    get: (): string | undefined => undefined,
    set: (): void => undefined,
    getSecret: (): string | undefined => undefined,
    mask: (): string | undefined => undefined,
  };
}

function makeAdapter(ok = true): IndexerAdapter {
  return {
    id: "test",
    name: "Test",
    url: "http://example.com",
    mediaScope: "both",
    supports: () => true,
    fetchCaps: async (): Promise<IndexerCaps> => {
      if (!ok) {
        throw new Error("caps failed");
      }
      return { searchModes: ["tvsearch"], categories: [{ id: "1000", name: "Movies" }] };
    },
    search: async () => (ok ? [] : Promise.reject(new Error("boom"))),
    rssFeed: async () => [],
  };
}

describe("IndexerRegistry", () => {
  test("add, list, findById, update, remove", () => {
    const db = freshDb();
    const registry = createIndexerRegistry(db, testLogger(), testSettings());

    const created = registry.add({
      name: "Test Indexer",
      url: "http://example.com",
      apiKey: null,
      enabled: true,
      priority: 5,
      mediaScope: "both",
      rateLimitMs: 1000,
    });
    expect(created.id).toBeGreaterThan(0);
    expect(created.name).toBe("Test Indexer");
    expect(created.enabled).toBe(true);

    const byId = registry.findById(created.id);
    expect(byId?.name).toBe("Test Indexer");

    const list = registry.list();
    expect(list.length).toBe(1);

    const updated = registry.update(created.id, { priority: 9 });
    expect(updated?.priority).toBe(9);

    const removed = registry.remove(created.id);
    expect(removed).not.toBeNull();
    expect(registry.findById(created.id)).toBeNull();
  });

  test("keeps the API key when another field changes, and clears it when asked", () => {
    const registry = createIndexerRegistry(freshDb(), testLogger(), testSettings());
    const { id } = registry.add({
      name: "Private",
      url: "http://example.com",
      apiKey: "SECRET",
      enabled: true,
      priority: 1,
      mediaScope: "both",
      rateLimitMs: 1000,
    });

    expect(registry.update(id, { enabled: false })?.apiKey).toBe("SECRET");
    expect(registry.update(id, { enabled: true })?.apiKey).toBe("SECRET");
    expect(registry.update(id, { apiKey: null })?.apiKey).toBeNull();
  });

  test("enabled only returns enabled indexers", () => {
    const db = freshDb();
    const registry = createIndexerRegistry(db, testLogger(), testSettings());

    registry.add({
      name: "A",
      url: "http://a.com",
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "both",
      rateLimitMs: 1000,
    });
    registry.add({
      name: "B",
      url: "http://b.com",
      apiKey: null,
      enabled: false,
      priority: 2,
      mediaScope: "both",
      rateLimitMs: 1000,
    });

    const enabled = registry.enabled();
    expect(enabled.length).toBe(1);
    expect(enabled[0]?.name).toBe("A");
  });

  test("test marks failures and restores on success", async () => {
    const db = freshDb();
    const registry = createIndexerRegistry(db, testLogger(), testSettings());

    const created = registry.add({
      name: "A",
      url: "http://a.com",
      apiKey: null,
      enabled: true,
      priority: 1,
      mediaScope: "both",
      rateLimitMs: 1000,
    });

    const failing = makeAdapter(false);
    const failed = await registry.test(created.id, failing);
    expect(failed).toEqual({ ok: false, reason: null });
    expect(registry.findById(created.id)?.consecutiveFailures).toBe(1);

    const passing = makeAdapter(true);
    const restored = await registry.test(created.id, passing);
    expect(restored).toEqual({ ok: true, reason: null });
    expect(registry.findById(created.id)?.consecutiveFailures).toBe(0);
  });

  test("an indexer that describes itself but refuses the key fails, with its reason", async () => {
    const registry = createIndexerRegistry(freshDb(), testLogger(), testSettings());
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request): Response =>
        new URL(request.url).searchParams.get("t") === "caps"
          ? new Response("<caps><searching/></caps>")
          : new Response('<error code="102" description="Premium members only"/>'),
    });
    const { id } = registry.add({
      name: "Refuses",
      url: `http://127.0.0.1:${server.port}/api`,
      apiKey: "key",
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    const adapter = registry.adapterFor(id);
    if (adapter === undefined) {
      throw new Error("expected an adapter");
    }

    try {
      const failed: string[] = [];
      expect(await registry.test(id, adapter)).toEqual({ ok: false, reason: "Premium members only" });
      expect(registry.findById(id)?.lastTestOk).toBe(false);
      await registry.search({
        query: "film",
        mediaType: "movies",
        onFailure: ({ name }) => {
          failed.push(name);
        },
      });
      expect(failed).toEqual(["Refuses (Premium members only)"]);
    } finally {
      await server.stop(true);
    }
  });

  test("an indexer that never answers does not lose the results of the others", async () => {
    const db = freshDb();
    const settings = createSettingsService(db, APP_SETTINGS);
    settings.set("indexers.searchTimeoutMs", "200");
    const registry = createIndexerRegistry(db, testLogger(), settings);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request): Promise<Response> => {
        if (new URL(request.url).pathname === "/silent") {
          await Bun.sleep(1000);
        }
        return new Response("<rss><channel><item><title>Found</title><guid>found</guid></item></channel></rss>");
      },
    });
    for (const name of ["silent", "answers"]) {
      registry.add({
        name,
        url: `http://127.0.0.1:${server.port}/${name}`,
        apiKey: null,
        enabled: true,
        priority: 0,
        mediaScope: "both",
        rateLimitMs: 0,
      });
    }

    try {
      const releases = await registry.search({ query: "found", mediaType: "movies" });
      expect(releases.map((release) => release.indexer)).toEqual(["answers"]);
    } finally {
      await server.stop(true);
    }
  });

  test("answers in time and lets a slow indexer finish its search", async () => {
    const registry = createIndexerRegistry(freshDb(), testLogger(), testSettings());
    const slow = Promise.withResolvers<null>();
    const served: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request): Promise<Response> => {
        const name = new URL(request.url).pathname.slice(1);
        if (name === "slow") {
          await slow.promise;
        }
        served.push(name);
        return name === "slow"
          ? new Response("gone", { status: 500 })
          : new Response("<rss><channel><item><title>Found</title><guid>found</guid></item></channel></rss>");
      },
    });
    for (const name of ["slow", "fast"]) {
      registry.add({
        name,
        url: `http://127.0.0.1:${server.port}/${name}`,
        apiKey: null,
        enabled: true,
        priority: 0,
        mediaScope: "both",
        rateLimitMs: 0,
      });
    }
    const pending: string[] = [];
    const failed: string[] = [];

    try {
      const releases = await registry.search({
        query: "found",
        mediaType: "movies",
        answerWithinMs: 200,
        onPending: ({ name }) => {
          pending.push(name);
        },
        onFailure: ({ name }) => {
          failed.push(name);
        },
      });
      expect(releases.map((release) => release.indexer)).toEqual(["fast"]);
      expect(pending).toEqual(["slow"]);

      slow.resolve(null);
      await Bun.sleep(100);
      expect(served).toEqual(["fast", "slow"]);
      expect(failed).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("does not wait out the time when every indexer has answered", async () => {
    const registry = createIndexerRegistry(freshDb(), testLogger(), testSettings());
    registry.add({
      name: "refuses",
      url: "http://127.0.0.1:1/",
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
    });
    const pending: string[] = [];
    const started = performance.now();

    await registry.search({
      query: "found",
      mediaType: "movies",
      answerWithinMs: 4000,
      onPending: ({ name }) => {
        pending.push(name);
      },
    });

    expect(pending).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
