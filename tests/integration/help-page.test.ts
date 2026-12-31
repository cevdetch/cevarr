/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../../src/core/app";
import { createLogger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { withShellRoutes } from "../../src/ui/routes";

const SECTIONS = ["setup", "decides", "queue", "importing", "books", "undo", "words", "keyboard"];

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

async function get(path: string): Promise<string> {
  const { db } = createTestDatabase("cevarr-help-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const downloadsService = testDownloadsService(db, settings, logger);
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(withShellRoutes(app, { db, logger, settings, downloadsService, metadata: {} as never }));
  const response = await app.handle(new Request(`http://localhost${path}`));
  expect(response.status).toBe(200);
  return response.text();
}

describe("help page", () => {
  test("has one anchored section per subject and a list of links to them", async () => {
    const html = await get("/help");

    expect(html).toContain('<h1 class="page-head__title">Help</h1>');
    for (const id of SECTIONS) {
      expect(html).toContain(`id="${id}"`);
      expect(html).toContain(`href="#${id}"`);
    }
  });

  test("is complete without JavaScript, with the filter left hidden", async () => {
    const html = await get("/help");

    expect(html).toMatch(/<div class="form__field" data-help-filter hidden/u);
    expect(html).not.toMatch(/<section[^>]*\shidden/u);
  });

  test("offers the source code", async () => {
    expect(await get("/help")).toContain('<a href="https://github.com/cevdetch/cevarr"');
    expect(await get("/help")).toContain("© 2026 Cevdet Haran");
    expect(await get("/settings?section=about")).toContain('<a href="https://github.com/cevdetch/cevarr"');
  });

  test("is linked from the sidebar and the shortcut list", async () => {
    const dashboard = await get("/");
    const help = await get("/help");

    expect(dashboard).toMatch(/<a class="sidebar__hint" href="\/help">/u);
    expect(dashboard).toContain('href="/help#keyboard"');
    expect(help).toMatch(/<a class="sidebar__hint" href="\/help" aria-current="page">/u);
  });

  test.each([
    ["/wanted", "decides"],
    ["/scan", "importing"],
  ])("%s links to its section", async (path, section) => {
    expect(await get(path)).toContain(`<a class="page-head__help" href="/help#${section}">`);
  });
});
