import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import { parseTrustedProxies } from "../../src/core/auth/client-address";
import { createLogger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { createCevarrApp } from "../../src/create-app";
import { createTestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

interface Admin {
  readonly folder: string;
  readonly get: (url: string) => Promise<Response>;
  readonly post: (url: string, body?: FormData) => Promise<Response>;
  readonly csrfToken: string;
  readonly anonymous: (url: string) => Promise<Response>;
}

/** The whole application with a signed-in administrator. */
async function bootApp(): Promise<Admin> {
  const { db, databasePath, directory, close } = createTestDatabase("cevarr-backup-pages-");
  runMigrations(db, loadCoreMigrations());
  const { app, scheduler } = createCevarrApp({
    config: {
      dataDir: directory,
      databasePath,
      configPath: path.join(directory, "cevarr.config.json"),
      host: "127.0.0.1",
      port: 0,
      logLevel: "error",
      trustedProxies: parseTrustedProxies(""),
      modules: ["movies"],
      modulesSetBy: null,
      composeProfiles: null,
      savedModules: [],
    },
    logger: createLogger({ level: "error", sink: discardLogLine }),
    db,
    version: "0.1.0",
    publicDir: path.join(import.meta.dir, "../../public"),
  });
  cleanups.push(async () => {
    await scheduler.stop();
    close();
  });
  const session = await createAuthService().createAdmin(db, "admin", "right-secret");
  const headers = { cookie: `cevarr_session=${session.sessionId}` };
  const send = async (url: string, init: RequestInit): Promise<Response> =>
    app.handle(new Request(`http://localhost${url}`, init));
  return {
    folder: path.join(directory, "backups"),
    get: async (url) => send(url, { headers }),
    post: async (url, body) =>
      send(url, {
        method: "POST",
        // A form with a body brings the token along, as from the browser.
        headers: body === undefined ? { ...headers, "x-csrf-token": session.csrfToken } : headers,
        body,
      }),
    csrfToken: session.csrfToken,
    anonymous: async (url) => send(url, {}),
  };
}

describe("backups in Settings", () => {
  test("one can be made, downloaded and deleted", async () => {
    const { folder, get, post, anonymous } = await bootApp();
    const empty = await get("/settings?section=backups");
    expect(await empty.text()).toContain("No backups yet.");

    const made = await post("/settings/backups");
    expect(made.headers.get("location")).toBe("/settings?section=backups");
    const [name = ""] = readdirSync(folder);
    const url = `/settings/backups/${name}`;
    const page = await get("/settings?section=backups");
    expect(await page.text()).toContain(`href="${url}"`);

    const refused = await anonymous(url);
    expect(refused.headers.get("location")).toBe("/login");

    const download = await get(url);
    expect(download.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
    expect(download.headers.get("cache-control")).toBe("no-store");
    const copy = Database.deserialize(await download.bytes());
    expect(copy.query("SELECT username FROM users").all()).toEqual([{ username: "admin" }]);
    copy.close();

    const deleted = await post(`${url}/delete`);
    expect(deleted.status).toBe(303);
    expect(readdirSync(folder)).toEqual([]);
    const gone = await get(url);
    expect(gone.status).toBe(404);
  });

  test("gives nothing but backups", async () => {
    const { get, post } = await bootApp();

    const read = await get("/settings/backups/..%2Fcevarr.db");
    const removed = await post("/settings/backups/..%2Fcevarr.db/delete");

    expect(read.status).toBe(404);
    expect(removed.status).toBe(404);
  });

  test("a failed daily backup shows on the dashboard until one works", async () => {
    const { folder, get, post } = await bootApp();
    writeFileSync(folder, "a file where the folder should be");
    await post("/settings/jobs/backups.daily/run");
    const failed = await get("/");
    expect(await failed.text()).toContain("The daily backup failed:");

    rmSync(folder);
    await post("/settings/jobs/backups.daily/run");
    const worked = await get("/");
    expect(await worked.text()).not.toContain("The daily backup failed:");
  });

  test("one can be chosen or uploaded to restore, and cancelled", async () => {
    const { folder, get, post, csrfToken } = await bootApp();
    const waits = async (): Promise<boolean> => {
      const page = await get("/settings?section=backups");
      const html = await page.text();
      return html.includes("A backup waits to be restored");
    };
    await post("/settings/backups");
    const [name = ""] = readdirSync(folder);
    expect(await waits()).toBe(false);

    await post(`/settings/backups/${name}/restore`);
    expect(await waits()).toBe(true);
    await post("/settings/backups/cancel-restore");
    expect(await waits()).toBe(false);

    const form = new FormData();
    const bytes = await Bun.file(path.join(folder, name)).bytes();
    form.set("backup", new File([bytes], "mine.db"));
    const forged = await post("/settings/backups/upload", form);
    expect(forged.status).toBe(403);
    expect(await waits()).toBe(false);

    form.set("csrf_token", csrfToken);
    await post("/settings/backups/upload", form);
    expect(await waits()).toBe(true);
    await post("/settings/backups/cancel-restore");

    form.set("backup", new File(["no backup"], "mine.db"));
    await post("/settings/backups/upload", form);
    expect(await waits()).toBe(false);
    const unknown = await post("/settings/backups/cevarr.db/restore");
    expect(unknown.status).toBe(404);
  });
});
