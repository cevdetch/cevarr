/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../../src/core/app";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { runMigrations } from "../../src/core/migrations";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { withShellRoutes } from "../../src/ui/routes";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function shellApp(): { app: ReturnType<typeof createApp>; db: Database } {
  const { db } = createTestDatabase("cevarr-shell-");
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
  return { app, db };
}

describe("credits", () => {
  test("show the logo and the notice of TMDB, and a link to TheTVDB", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/settings?section=about"));
    const html = await response.text();

    expect(html).toContain('src="/img/tmdb.svg"');
    expect(html).toContain(
      "This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.",
    );
    expect(html).toContain('href="https://thetvdb.com/"');
    expect(html).toContain('href="https://opensubtitles.com"');
  });

  test("Cevarr serves the logo itself", async () => {
    const { db } = createTestDatabase("cevarr-shell-");
    databases.push(db);
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0", publicDir: "public" });
    const logo = await app.handle(new Request("http://localhost/img/tmdb.svg"));

    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/svg+xml");
  });
});

describe("installing Cevarr on a phone", () => {
  test("every page points to the manifest and to an icon for iOS", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));
    const html = await response.text();

    expect(html).toContain('<link rel="manifest" href="/img/site.webmanifest" />');
    expect(html).toContain('<link rel="apple-touch-icon" href="/img/apple-touch-icon.png" />');
    expect(html).toContain('<link rel="icon" href="/img/icon.svg" type="image/svg+xml" />');
    expect(html).toContain("viewport-fit=cover");
  });

  test("the manifest and its icons are served without a login", async () => {
    const { db } = createTestDatabase("cevarr-shell-");
    databases.push(db);
    const app = createApp({ db, logger: quietLogger(), version: "0.1.0", publicDir: "public" });
    const response = await app.handle(new Request("http://localhost/img/site.webmanifest"));

    expect(response.headers.get("content-type")).toBe("application/manifest+json");
    const manifest: unknown = await response.json();
    expect(manifest).toMatchObject({ start_url: "/", display: "standalone" });
    const icons = [...JSON.stringify(manifest).matchAll(/"src":"(?<src>[^"]+)"/gu)].map((match) => match.groups?.src);
    expect(icons).toHaveLength(3);
    const served = await Promise.all(
      [...icons, "/img/apple-touch-icon.png"].map(async (icon) =>
        app.handle(new Request(`http://localhost${String(icon)}`)),
      ),
    );
    expect(served.map((icon) => icon.headers.get("content-type"))).toEqual(served.map(() => "image/png"));
  });
});

describe("settings on a phone", () => {
  test("are a list first, and a section leads back to it", async () => {
    const { app } = shellApp();
    const list = await app.handle(new Request("http://localhost/settings"));
    const section = await app.handle(new Request("http://localhost/settings?section=indexers"));
    const listHtml = await list.text();
    const sectionHtml = await section.text();

    expect(listHtml).toContain('class="settings settings--listed"');
    expect(listHtml).not.toContain("All settings");
    expect(sectionHtml).toContain('class="settings"');
    expect(sectionHtml).toMatch(/href="\/settings">\s*All settings/u);
  });
});

describe("shell routes", () => {
  test("GET / renders dashboard in the shell", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Welcome to Cevarr");
    expect(html).toContain("Dashboard");
    expect(html).toContain("Skip to content");
    expect(html).toContain("/css/app.css");
  });

  test("GET / renders the mobile navigation controls", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("data-nav-toggle");
    expect(html).toContain('aria-label="Open navigation"');
    expect(html).toContain('aria-controls="site-nav"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('id="site-nav"');
    expect(html).toContain("data-nav-backdrop");
  });

  test("the search submit button is hidden and out of the tab order", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));

    expect(await response.text()).toMatch(
      /<button type="submit" class="visually-hidden" tabindex="-1">\s*Search\s*<\/button>/u,
    );
  });

  test("a page that is only a list does not show its title twice", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/history"));
    const html = await response.text();

    expect(html).toContain('<h1 class="page-head__title">History</h1>');
    expect(html).toContain('<h2 class="card__title visually-hidden">History</h2>');
  });

  test("undo history is reached from history and links back", async () => {
    const { app } = shellApp();
    const history = await app.handle(new Request("http://localhost/history"));
    const undo = await app.handle(new Request("http://localhost/recently-deleted"));
    const historyHtml = await history.text();
    const undoHtml = await undo.text();

    expect(historyHtml).toMatch(
      /<a class="button button--small" href="\/recently-deleted">[\s\S]{0,400}?Undo history\s*<\/a>/u,
    );
    expect(undoHtml).toMatch(
      /<nav class="page-head__crumb"[^>]*>\s*<a class="back-link" href="\/history">\s*History\s*<\/a>/u,
    );
    expect(undoHtml).not.toContain("Back to history");
    expect(undoHtml).toMatch(/href="\/history"\s+aria-current="page"/u);
  });

  test("GET / renders the keyboard shortcuts help dialog", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("data-shortcuts-open");
    expect(html).toContain("data-shortcuts-dialog");
    expect(html).toContain('id="shortcuts-dialog"');
    expect(html).toContain('aria-labelledby="shortcuts-title"');
    expect(html).toContain("Keyboard shortcuts");
    expect(html).toContain("Focus search");
    expect(html).toContain("Open queue");
    expect(html).toContain("Open calendar");
    expect(html).toContain("Filter failed queue");
    expect(html).toContain("Add a title");
    expect(html).toContain('<kbd class="kbd">F</kbd>');
    expect(html).toContain("data-shortcuts-switch");
    expect(html).toContain('<kbd class="kbd">A</kbd>');
  });

  test("GET / renders the shared destructive-action confirm dialog", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('id="confirm-dialog"');
    expect(html).toContain("data-confirm-dialog");
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-labelledby="confirm-text"');
    expect(html).toContain('id="confirm-text"');
    expect(html).toContain('<div class="confirm__detail" id="confirm-detail" data-confirm-body hidden');
    expect(html).toContain('aria-describedby="confirm-detail"');
    expect(html).toContain("data-confirm-cancel");
    expect(html).toContain("data-confirm-slot");
  });

  test("GET /settings renders general settings", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/settings"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("App name");
    expect(html).toContain("Timezone");
    expect(html).toContain("General");
    expect(html).toContain("About / credits");
  });

  test("GET /settings?section=metadata renders TMDB masked key", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/settings?section=metadata"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("TMDB API key");
    expect(html).toContain("readonly");
  });

  test("POST /settings saves and redirects with flash", async () => {
    const { app, db } = shellApp();
    const settings = createSettingsService(db, [
      { key: "app.name", default: "Cevarr" },
      { key: "general.timezone", default: "UTC" },
      { key: "metadata.tmdbApiKey", default: "", secret: true },
    ]);
    settings.set("app.name", "Original");

    const response = await app.handle(
      new Request("http://localhost/settings", {
        method: "POST",
        body: "key=app.name&value=Renamed",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings?section=general");

    expect(settings.get("app.name")).toBe("Renamed");

    const flashCookie = response.headers.get("set-cookie");
    expect(flashCookie).toContain("cevarr_flash");
    expect(decodeURIComponent(flashCookie ?? "")).toContain("Settings saved.");
  });

  test("GET /unknown returns 404 HTML", async () => {
    const { app } = shellApp();
    const response = await app.handle(new Request("http://localhost/unknown"));
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("Not Found");
  });

  test("the `a` shortcut targets data-add-href with /movies fallback", async () => {
    const source = await Bun.file("public/js/app.js").text();
    expect(source).toContain('querySelector("[data-add-href]")');
    expect(source).toContain("dataset.addHref");
    expect(source).toContain('?? "/movies"');
    // No hardcoded navigation except the documented fallback.
    const assignIndex = source.indexOf('location.assign("/movies")');
    expect(assignIndex).toBe(-1);
  });
});
