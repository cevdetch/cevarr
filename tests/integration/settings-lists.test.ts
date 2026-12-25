/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createApp } from "../../src/core/app";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { createSettingsService } from "../../src/core/settings";
import { formatDateTime } from "../../src/ui/html";
import { runMigrations } from "../../src/core/migrations";
import { withShellRoutes } from "../../src/ui/routes";
import { breadcrumbs } from "../fixtures/breadcrumbs";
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
  const { db } = createTestDatabase("cevarr-settings-lists-");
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
  fields: Readonly<Record<string, string | undefined>>,
): Promise<Response> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      form.set(key, value);
    }
  }
  return app.handle(new Request(`http://localhost${path}`, { method: "POST", body: form }));
}

async function getHtml(app: ReturnType<typeof createApp>, path: string): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`));
}

async function html(app: ReturnType<typeof createApp>, path: string): Promise<string> {
  const response = await getHtml(app, path);
  return response.text();
}

/** The path of the undo action a redirect carries in its flash. */
function undoPath(response: Response): string {
  const cookie = decodeURIComponent(response.headers.get("set-cookie") ?? "");
  return /\/undo\/[0-9a-f-]+/u.exec(cookie)?.[0] ?? "";
}

const INDEXER = {
  name: "Test Indexer",
  url: "http://idx.test/torznab",
  apiKey: "",
  mediaScope: "both",
  priority: "0",
};

const CLIENT = { name: "Box", baseUrl: "http://box.test:8080", username: "", password: "" };

function addClosed(label: string): string {
  return `<details class="settings-add mt-4"><summary class="button settings-add__toggle">${label}</summary>`;
}

function addOpen(label: string): string {
  return `<details class="settings-add mt-4" open><summary class="button settings-add__toggle">${label}</summary>`;
}

describe("settings lists with an add form", () => {
  test.each([
    ["indexers", "Add an indexer"],
    ["download-clients", "Add a download client"],
    ["root-folders", "Add a root folder"],
  ])("opens the form under an empty %s list", async (section, label) => {
    const { app } = shellApp();

    const page = await html(app, `/settings?section=${section}`);

    expect(page).toContain(addOpen(label));
    expect(page.indexOf("</table>")).toBeLessThan(page.indexOf(label));
  });

  test.each([
    { section: "indexers", action: "/settings/indexers", fields: INDEXER, label: "Add an indexer" },
    {
      section: "download-clients",
      action: "/settings/download-clients",
      fields: CLIENT,
      label: "Add a download client",
    },
    {
      section: "custom-formats",
      action: "/settings/custom-formats",
      fields: { name: "REMUX", field_0: "source", operator_0: "is", value_0: "BluRay" },
      label: "Add a custom format",
    },
    {
      section: "root-folders",
      action: "/settings/root-folders",
      fields: { module: "movies", path: "/data/movies" },
      label: "Add a root folder",
    },
  ])("closes the form under a filled $section list", async ({ section, action, fields, label }) => {
    const { app } = shellApp();
    await postForm(app, action, fields);

    const page = await html(app, `/settings?section=${section}`);

    expect(page).toContain(addClosed(label));
    expect(page.indexOf("</table>")).toBeLessThan(page.indexOf(label));
  });

  test("lists quality profiles before the form to add one", async () => {
    const { app } = shellApp();

    const page = await html(app, "/settings?section=quality-profiles");

    expect(page).toContain("Add a quality profile</summary>");
    expect(page.indexOf("</table>")).toBeLessThan(page.indexOf("Add a quality profile"));
  });

  test("puts the options of the download clients below the list", async () => {
    const { app } = shellApp();

    const page = await html(app, "/settings?section=download-clients");

    expect(page.indexOf("Add a download client")).toBeLessThan(
      page.indexOf("/settings/download-clients/auto-import"),
    );
  });

  test.each([
    {
      action: "/settings/indexers",
      fields: { ...INDEXER, url: "", name: '"><b>x' },
      label: "Add an indexer",
      message: "Name and URL are required.",
    },
    {
      action: "/settings/download-clients",
      fields: { ...CLIENT, baseUrl: "", name: '"><b>x' },
      label: "Add a download client",
      message: "Name and base URL are required.",
    },
    {
      action: "/settings/quality-profiles",
      fields: { name: '"><b>x', mediaType: "" },
      label: "Add a quality profile",
      message: "Enter a name and choose a media type.",
    },
    {
      action: "/settings/custom-formats",
      fields: { name: "", field_0: "source", operator_0: "is", value_0: '"><b>x' },
      label: "Add a custom format",
      message: "Enter a name for the format.",
    },
    {
      action: "/settings/root-folders",
      fields: { module: "", path: '"><b>x' },
      label: "Add a root folder",
      message: "Choose a module and enter an absolute path.",
    },
  ])(
    "shows $action again with the form open and filled",
    async ({ action, fields, label, message }) => {
      const { app } = shellApp();

      const response = await postForm(app, action, fields);
      const page = await response.text();

      expect(response.status).toBe(400);
      expect(page).toContain(addOpen(label));
      expect(page).toContain(message);
      expect(page).toContain('value="&quot;&gt;&lt;b&gt;x"');
      expect(page).not.toContain('"><b>x');
    },
  );

  test("shows when an indexer was last tested", async () => {
    const { app, db } = shellApp();
    await postForm(app, "/settings/indexers", INDEXER);
    db.prepare("UPDATE indexers SET last_test_ok = 1, last_tested_at = ?").run(
      "2026-03-04T05:06:00.000Z",
    );

    const page = await html(app, "/settings?section=indexers");

    expect(page).toContain("Last check");
    expect(page).toContain("Last test passed");
    expect(page).toContain(formatDateTime("2026-03-04T05:06:00.000Z", "UTC"));
  });
});

function registry(db: Database): ReturnType<typeof createIndexerRegistry> {
  return createIndexerRegistry(db, quietLogger(), createSettingsService(db, []));
}

describe("enable and disable from the list", () => {
  test.each([
    { section: "indexers", action: "/settings/indexers", fields: INDEXER, noun: "indexer" },
    {
      section: "download-clients",
      action: "/settings/download-clients",
      fields: CLIENT,
      noun: "download client",
    },
  ])("disables and enables $section with undo", async ({ section, action, fields, noun }) => {
    const { app, db } = shellApp();
    await postForm(app, action, fields);
    const enabled = (): boolean | undefined =>
      section === "indexers"
        ? registry(db).list()[0]?.enabled
        : createDownloadRepository(db).listDownloadClients()[0]?.enabled;
    const before = await html(app, `/settings?section=${section}`);
    expect(before).toContain(`action="${action}/1/enabled"`);
    expect(before).toContain('<input type="hidden" name="enabled" value="false"/>');

    const response = await postForm(app, `${action}/1/enabled`, { enabled: "false" });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/settings?section=${section}`);
    expect(enabled()).toBe(false);
    const after = await html(app, `/settings?section=${section}`);
    expect(after).toContain('<input type="hidden" name="enabled" value="true"/>');

    const undone = await postForm(app, undoPath(response), {});

    expect(undone.status).toBe(303);
    expect(enabled()).toBe(true);
    expect(decodeURIComponent(undone.headers.get("set-cookie") ?? "").toLowerCase()).toContain(
      noun,
    );
  });

  test("keeps the API key of an indexer through disabling and undo", async () => {
    const { app, db } = shellApp();
    await postForm(app, "/settings/indexers", { ...INDEXER, apiKey: "SECRET" });

    const response = await postForm(app, "/settings/indexers/1/enabled", { enabled: "false" });
    expect(registry(db).list()[0]?.apiKey).toBe("SECRET");

    await postForm(app, undoPath(response), {});
    expect(registry(db).list()[0]?.apiKey).toBe("SECRET");
  });

  test("offers no undo when nothing changed", async () => {
    const { app } = shellApp();
    await postForm(app, "/settings/indexers", INDEXER);

    const response = await postForm(app, "/settings/indexers/1/enabled", { enabled: "true" });

    expect(response.status).toBe(303);
    expect(undoPath(response)).toBe("");
  });

  test.each(["/settings/indexers/9/enabled", "/settings/download-clients/9/enabled"])(
    "answers 404 for %s",
    async (path) => {
      const { app } = shellApp();

      const response = await postForm(app, path, { enabled: "false" });

      expect(response.status).toBe(404);
    },
  );

  test("does not undo onto an indexer that was removed", async () => {
    const { app, db } = shellApp();
    await postForm(app, "/settings/indexers", INDEXER);
    const response = await postForm(app, "/settings/indexers/1/enabled", { enabled: "false" });
    await postForm(app, "/settings/indexers/1/delete", {});
    await postForm(app, "/settings/indexers", { ...INDEXER, name: "Other" });
    db.prepare("UPDATE indexers SET id = 1, enabled = 0").run();

    const undone = await postForm(app, undoPath(response), {});

    expect(undone.status).toBe(410);
    expect(registry(db).list()[0]?.enabled).toBe(false);
  });

  test("leaves a reverted change out of the undo history", async () => {
    const { app } = shellApp();
    await postForm(app, "/settings/indexers", { ...INDEXER, name: "Reverted one" });
    await postForm(app, "/settings/indexers/1/enabled", { enabled: "false" });
    await postForm(app, "/settings/indexers/1/enabled", { enabled: "true" });

    const page = await html(app, "/recently-deleted");

    // The disabling is overtaken; the enabling after it can still be undone.
    expect(page.split("Reverted one").length - 1).toBe(1);
    expect(page).toContain("enabled or disabled");
  });
});

function settingsTrail(section: string, label: string): [string, string][] {
  return [
    ["/settings", "Settings"],
    [`/settings?section=${section}`, label],
  ];
}

describe("the trail above a page below settings", () => {
  test("names settings and the section", async () => {
    const { app, db } = shellApp();
    await postForm(app, "/settings/indexers", INDEXER);
    await postForm(app, "/settings/download-clients", CLIENT);
    const profile = db.query<{ id: number }, []>("SELECT id FROM quality_profiles LIMIT 1").get();
    const format = db.query<{ id: number }, []>("SELECT id FROM custom_formats LIMIT 1").get();

    const trail = async (path: string): Promise<[string, string][]> =>
      breadcrumbs(await html(app, path));

    expect(await trail("/settings/indexers/1/edit")).toEqual(settingsTrail("indexers", "Indexers"));
    expect(await trail("/settings/download-clients/1/edit")).toEqual(
      settingsTrail("download-clients", "Download clients"),
    );
    expect(await trail(`/settings/quality-profiles/${String(profile?.id)}`)).toEqual(
      settingsTrail("quality-profiles", "Quality profiles"),
    );
    expect(await trail(`/settings/custom-formats/${String(format?.id)}/edit`)).toEqual(
      settingsTrail("custom-formats", "Custom formats"),
    );
    expect(await trail("/settings?section=indexers")).toEqual([]);
  });
});
