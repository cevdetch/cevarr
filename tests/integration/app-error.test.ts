import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/core/app";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function tempDatabase(): TestDatabase {
  const database = createTestDatabase("cevarr-app-error-");
  databases.push(database);
  runMigrations(database.db, loadCoreMigrations());
  return database;
}

describe("HTML error pages", () => {
  test("returns HTML 404 for browser requests to unknown paths", async () => {
    const { db } = tempDatabase();
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0" });

    const response = await app.handle(
      new Request("http://localhost/unknown", {
        headers: { accept: "text/html" },
      }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("Not Found");
    expect(html).toContain("doesn&#039;t exist");
    expect(html).toContain("Error 404");
    // What happened comes before the number.
    expect(html.indexOf("doesn&#039;t exist")).toBeLessThan(html.indexOf("Error 404"));
    expect(html).toContain("Back to dashboard");
  });

  test("returns JSON 404 for non-browser requests", async () => {
    const { db } = tempDatabase();
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0" });

    const response = await app.handle(
      new Request("http://localhost/unknown", {
        headers: { accept: "application/json" },
      }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ ok: false, error: "Not Found" });
  });
});
