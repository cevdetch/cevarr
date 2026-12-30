import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listRecycled } from "../../src/core/library/recycle";
import { createVersionsRepository } from "../../src/core/library/versions";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const opened: LibraryApp[] = [];
const databases: TestDatabase[] = [];

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
  for (const database of databases.splice(0)) {
    database.close();
  }
});

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
async function boot() {
  const app = await bootLibraryApp({ modules: ["movies"] });
  opened.push(app);
  const database = createTestDatabase("cevarr-recycle-pages-");
  databases.push(database);
  const root = path.join(database.directory, "library");
  mkdirSync(root);
  const film = app.addMovie("Film & Co");
  const file = path.join(root, "Film.mkv");
  writeFileSync(file, "film");
  const fileId = app.addFile(film, "Film.mkv", { path: file });
  return { ...app, film, file, fileId, root, base: `/movies/${String(film)}` };
}

const LIST = "/recently-deleted";
const DELETE_FILES = [["deleteFiles", "on"]] as const;

describe("the recycle folder on the pages", () => {
  test("offers to put back a deleted movie, in the message and in the list", async () => {
    const app = await boot();
    const asked = await app.get(`${app.base}/delete`);
    expect(asked.html).toContain("wait in the recycle folder for 7 days and can be put back until then");

    const deleted = await app.post(`${app.base}/delete`, DELETE_FILES);
    expect(existsSync(app.file)).toBe(false);
    const message = flashOf(deleted);
    expect(message).toContain("Its files wait in the recycle folder for 7 days.");
    const action = /\/recycled\/\d+\/restore/u.exec(message)?.[0] ?? "";
    expect(action).not.toBe("");

    const { html } = await app.get(LIST);
    expect(html).toContain(`action="${action}"`);
    expect(html).toContain("Film &amp; Co");
    expect(html).toContain("1 file, 4 B");

    const restored = await app.post(action);
    expect(restored.headers.get("location")).toBe(app.base);
    expect(flashOf(restored)).toContain("with 1 file.");
    expect(existsSync(app.file)).toBe(true);
    const after = await app.get(LIST);
    expect(after.html).toContain("The recycle folder is empty");
    const history = await app.get("/history");
    expect(history.html).toContain("the removal with its files of");
  });

  test("says why nothing was deleted", async () => {
    const app = await boot();
    chmodSync(app.root, 0o555);
    const refused = await app.post(`${app.base}/delete`, DELETE_FILES);
    chmodSync(app.root, 0o755);

    expect(refused.headers.get("location")).toBe(`${app.base}/delete`);
    expect(flashOf(refused)).toContain("Nothing was deleted.");
    expect(existsSync(app.file)).toBe(true);
    const page = await app.get(app.base);
    expect(page.status).toBe(200);
  });

  test("puts a removed version back", async () => {
    const app = await boot();
    const versions = createVersionsRepository(app.db);
    const { id } = versions.add({ itemId: app.film, name: "4K", qualityProfileId: null });
    app.db.query("UPDATE media_files SET version_id = ? WHERE id = ?").run(id, app.fileId);
    const address = `${app.base}/versions/${String(id)}/delete`;
    const asked = await app.get(address);
    expect(asked.html).toContain("wait in the recycle folder for 7 days");

    const removed = await app.post(address, DELETE_FILES);
    expect(existsSync(app.file)).toBe(false);
    await app.post(/\/recycled\/\d+\/restore/u.exec(flashOf(removed))?.[0] ?? "");

    expect(existsSync(app.file)).toBe(true);
    expect(versions.byId(id)?.name).toBe("4K");
  });

  test("deletes one entry or all of them for good", async () => {
    const app = await boot();
    await app.post(`${app.base}/delete`, DELETE_FILES);
    const [entry] = listRecycled(app.db);
    const address = `/recycled/${String(entry?.id)}`;

    const gone = await app.post(`${address}/delete`);
    expect(gone.headers.get("location")).toBe(`${LIST}#recycle-folder`);
    expect(readdirSync(app.root)).toEqual([]);
    expect(flashOf(await app.post(`${address}/delete`))).toContain("no longer in the recycle folder");
    expect(flashOf(await app.post(`${address}/restore`))).toContain("Nothing was changed.");

    writeFileSync(app.file, "film");
    const other = app.addMovie("Other");
    app.addFile(other, "Film.mkv", { path: app.file });
    await app.post(`/movies/${String(other)}/delete`, DELETE_FILES);
    expect(listRecycled(app.db)).toHaveLength(1);
    await app.post("/recycled/empty");
    expect(listRecycled(app.db)).toEqual([]);
    expect(readdirSync(app.root)).toEqual([]);
  });

  test("keeps files as long as the setting says", async () => {
    const app = await boot();
    const settings = "/settings?section=root-folders";
    const form = await app.get(settings);
    expect(form.html).toContain('name="days"');

    const saved = await app.post("/settings/recycle", [["days", "30"]]);
    expect(saved.headers.get("location")).toBe(settings);
    expect(app.settings.get("library.recycleDays")).toBe("30");

    const answers = await Promise.all(
      ["", "-1", "1.5", "366", "week"].map(async (days) => app.post("/settings/recycle", [["days", days]])),
    );
    expect(answers.map((answer) => flashOf(answer).includes("from 0 to 365"))).toEqual([true, true, true, true, true]);
    expect(app.settings.get("library.recycleDays")).toBe("30");

    await app.post("/settings/recycle", [["days", "0"]]);
    const [list, asked] = await Promise.all([app.get(LIST), app.get(`${app.base}/delete`)]);
    expect(list.html).toContain("The recycle folder is off");
    expect(asked.html).toContain("Deleted files cannot be restored.");
    await app.post(`${app.base}/delete`, DELETE_FILES);
    expect(readdirSync(app.root)).toEqual([]);
  });
});
