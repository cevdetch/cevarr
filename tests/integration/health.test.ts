import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/core/app";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { collectingSink, discardLogLine, parseLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

function tempDatabase(): TestDatabase {
  const database = createTestDatabase("cevarr-health-");
  databases.push(database);
  return database;
}

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

describe("GET /health", () => {
  test("reports ok and database connectivity", async () => {
    const { db } = tempDatabase();
    runMigrations(db, loadCoreMigrations());
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0" });

    const response = await app.handle(new Request("http://localhost/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ ok: true, db: true, version: "0.1.0" });
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/u);
  });

  test("logs the request with its id, method, path, and status", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "info", sink: collectingSink(lines) });
    const { db } = tempDatabase();
    const app = createApp({ db, logger, version: "0.1.0" });

    const response = await app.handle(new Request("http://localhost/health"));
    await Bun.sleep(0);

    const requestLine = lines
      .map((line) => parseLogLine(line))
      .find((line) => line.msg === "request");
    expect(requestLine).toMatchObject({ method: "GET", path: "/health", status: 200 });
    expect(requestLine?.requestId).toBe(response.headers.get("x-request-id"));
  });

  test("returns 503 when the database is unavailable", async () => {
    const database = tempDatabase();
    database.close();
    const app = createApp({ db: database.db, logger: quietLogger(), version: "0.1.0" });

    const response = await app.handle(new Request("http://localhost/health"));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, db: false, version: "0.1.0" });
  });

  test("returns JSON 404 for unknown paths", async () => {
    const { db } = tempDatabase();
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0" });

    const response = await app.handle(new Request("http://localhost/missing"));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "Not Found" });
  });
});
