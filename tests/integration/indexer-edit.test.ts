/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../../src/core/app";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { withShellRoutes } from "../../src/ui/routes";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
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
  settings: ReturnType<typeof createSettingsService>;
} {
  const { db } = createTestDatabase("cevarr-indexer-edit-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  const logger = quietLogger();
  const downloadsService = testDownloadsService(db, settings, logger);
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(withShellRoutes(app, { db, logger, settings, downloadsService, metadata: {} as never }));
  return { app, db, settings };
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

describe("indexer edit routes", () => {
  test("add indexer via POST /settings/indexers", async () => {
    const { app, db } = shellApp();
    const response = await postForm(app, "/settings/indexers", {
      name: "Test Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("/settings?section=indexers");

    const registry = createIndexerRegistry(db, quietLogger(), createSettingsService(db, []));
    const indexers = registry.list();
    expect(indexers.length).toBe(1);
    expect(indexers[0]?.name).toBe("Test Indexer");
  });

  test("GET /settings?section=indexers shows Edit link", async () => {
    const { app } = shellApp();
    await postForm(app, "/settings/indexers", {
      name: "Test Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    const response = await getHtml(app, "/settings?section=indexers");
    const html = await response.text();
    expect(html).toContain("/settings/indexers/1/edit");
    expect(html).toMatch(/<span class="table__mono">1<\/span>\s+<strong/u);
  });

  test("GET /settings/indexers/1/edit renders edit form", async () => {
    const { app } = shellApp();
    await postForm(app, "/settings/indexers", {
      name: "Test Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    const response = await getHtml(app, "/settings/indexers/1/edit");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/settings/indexers/1/edit"');
    expect(html).toContain('value="Test Indexer"');
    expect(html).toContain('value="http://idx.test/torznab"');
    expect(html).toMatch(/<h2 class="card__title">\s*Edit Test Indexer/u);
  });

  test("POST /settings/indexers/1/edit updates name, scope and priority", async () => {
    const { app, db } = shellApp();
    await postForm(app, "/settings/indexers", {
      name: "Test Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    const response = await postForm(app, "/settings/indexers/1/edit", {
      name: "Renamed Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "movies",
      priority: "5",
      enabled: "on",
    });
    expect(response.status).toBe(303);

    const settings = createSettingsService(db, []);
    const registry = createIndexerRegistry(db, quietLogger(), settings);
    const indexer = registry.findById(1);
    expect(indexer?.name).toBe("Renamed Indexer");
    expect(indexer?.mediaScope).toBe("movies");
    expect(indexer?.priority).toBe(5);
    expect(indexer?.enabled).toBe(true);
  });

  test("the indexer table names the scope in words", async () => {
    const { app } = shellApp();
    const add = async (mediaScope: string): Promise<Response> =>
      postForm(app, "/settings/indexers", {
        name: `Indexer ${mediaScope}`,
        url: "http://idx.test/torznab",
        apiKey: "",
        mediaScope,
        priority: "0",
      });
    await add("both");
    await add("movies");

    const response = await getHtml(app, "/settings?section=indexers");
    const html = await response.text();

    expect(html).toContain("<td>All libraries</td>");
    expect(html).toContain("<td>Movies only</td>");
  });

  test("POST /settings/indexers/1/edit without name returns 400", async () => {
    const { app } = shellApp();
    await postForm(app, "/settings/indexers", {
      name: "Test Indexer",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    const response = await postForm(app, "/settings/indexers/1/edit", {
      name: "",
      url: "http://idx.test/torznab",
      apiKey: "",
      mediaScope: "both",
      priority: "0",
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("Name and URL are required.");
  });

  test("GET /settings/indexers/999/edit returns 404", async () => {
    const { app } = shellApp();
    const response = await getHtml(app, "/settings/indexers/999/edit");
    expect(response.status).toBe(404);
  });
});
