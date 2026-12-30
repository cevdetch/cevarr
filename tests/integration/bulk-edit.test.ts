import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { createTestDatabase } from "../fixtures/database";

const opened: LibraryApp[] = [];

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
});

/** The message a redirect carries, with its quotes as they are shown. */
function said(response: Response): string {
  return flashOf(response).replaceAll(String.raw`\"`, '"');
}

interface Shelf extends LibraryApp {
  readonly films: readonly number[];
  readonly album: number;
  readonly folder: number;
  readonly root: string;
  readonly profile: number;
  readonly fields: (id: number) => {
    monitor: number;
    root_folder_id: number | null;
    quality_profile_id: number | null;
  };
  readonly titles: () => readonly string[];
}

async function boot(count = 3): Promise<Shelf> {
  const app = await bootLibraryApp({ modules: ["movies", "music"] });
  opened.push(app);
  const { directory: root } = createTestDatabase("cevarr-bulk-edit-");
  const films = Array.from({ length: count }, (_, index) =>
    app.addMovie(`Arrival ${String(index + 1).padStart(2, "0")}`),
  );
  const album = app.addAlbum("Arrival Songs");
  const folder = Number(
    app.db.query("INSERT INTO root_folders (module, path, created_at) VALUES ('movies', ?, '2020-01-01')").run(root)
      .lastInsertRowid,
  );
  const row = app.db
    .query<{ id: number }, []>("SELECT id FROM quality_profiles WHERE media_type = 'movies' ORDER BY id DESC")
    .get();
  const fields: Shelf["fields"] = (id) => {
    const found = app.db
      .query<ReturnType<Shelf["fields"]>, [number]>(
        "SELECT monitor, root_folder_id, quality_profile_id FROM items WHERE id = ?",
      )
      .get(id);
    if (found === null) {
      throw new Error("no such item");
    }
    return found;
  };
  const titles = (): readonly string[] =>
    app.db
      .query<{ title: string }, []>("SELECT title FROM items ORDER BY title")
      .all()
      .map(({ title }) => title);
  return { ...app, films, album, folder, root, profile: row?.id ?? 0, fields, titles };
}

function ticked(ids: readonly number[]): (readonly [string, string])[] {
  return ids.map((id) => ["ids", String(id)] as const);
}

function named(ids: readonly number[]): readonly [string, string] {
  return ["items", ids.join(",")];
}

/** A film with a real file in the library folder. */
function putFile(app: Shelf, id: number): string {
  const file = path.join(app.root, String(id), "film.mkv");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "film");
  app.addFile(id, "film.mkv", { path: file });
  return file;
}

describe("the selection", () => {
  test("the list offers to edit and to delete it", async () => {
    const app = await boot();

    const { html } = await app.get("/movies");

    expect(html).toContain('formaction="/movies/edit-selected"');
    expect(html).toContain('formaction="/movies/delete-selected"');
  });

  test.each(["edit-selected", "delete-selected"])("%s names the titles and keeps the way back", async (action) => {
    const app = await boot();
    const [first = 0, second = 0] = app.films;

    const response = await app.post(`/movies/${action}`, [...ticked([first, second, app.album]), ["filter", "wanted"]]);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Arrival 01 (2020)");
    expect(html).toContain("Arrival 02 (2020)");
    expect(html).not.toContain("Arrival 03");
    expect(html).not.toContain("Arrival Songs");
    expect(html).toContain(`value="${String(first)},${String(second)}"`);
    expect(html).toContain(`/movies?filter=wanted&amp;selected=${String(first)}&amp;selected=${String(second)}`);
  });

  test("everything that matches goes past the page, and past the ticked rows", async () => {
    const app = await boot(30);
    app.addMovie("Solaris");

    const response = await app.post("/movies/edit-selected", [
      ...ticked(app.films.slice(0, 1)),
      ["match", "all"],
      ["filter", "all"],
      ["query", "Arrival"],
    ]);
    const html = await response.text();

    expect(html).toContain("Edit 30 movies");
    expect(html).toContain("20 more titles");
    expect(html).not.toContain("Solaris");
    expect(html).not.toContain("selected=");
  });

  test("an unknown filter never widens to the whole library", async () => {
    const app = await boot();

    const response = await app.post("/movies/delete-selected", [
      ["match", "all"],
      ["filter", "nonsense"],
    ]);

    expect(response.status).toBe(303);
    expect(said(response)).toContain('"type":"error"');
  });

  test("nothing ticked leads back to the same view", async () => {
    const app = await boot();

    const response = await app.post("/movies/edit-selected", [["filter", "wanted"]]);

    expect(response.headers.get("location")).toBe("/movies?filter=wanted");
    expect(said(response)).toContain("Nothing was selected.");
  });
});

describe("editing", () => {
  test("only what was chosen changes, and undo takes it back", async () => {
    const app = await boot();
    const [first = 0, second = 0, third = 0] = app.films;
    app.db.query("UPDATE items SET monitor = 0 WHERE id = ?").run(first);

    const response = await app.post("/movies/edit-selected/save", [
      named([first, second]),
      ["filter", "all"],
      ["offset", "50"],
      ["monitor", ""],
      ["rootFolderId", String(app.folder)],
      ["qualityProfileId", String(app.profile)],
    ]);

    expect(response.headers.get("location")).toBe("/movies?filter=all&offset=50");
    expect(said(response)).toContain("Updated 2 movies.");
    const after = { root_folder_id: app.folder, quality_profile_id: app.profile };
    expect(app.fields(first)).toEqual({ monitor: 0, ...after });
    expect(app.fields(second)).toEqual({ monitor: 1, ...after });
    expect(app.fields(third).root_folder_id).toBeNull();

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain("Changed 2 movies back.");
    expect(app.fields(first)).toEqual({ monitor: 0, root_folder_id: null, quality_profile_id: null });
    expect(app.fields(second)).toEqual({ monitor: 1, root_folder_id: null, quality_profile_id: null });
  });

  test("monitoring alone leaves the folder and the profile", async () => {
    const app = await boot();
    const [first = 0] = app.films;
    app.db.query("UPDATE items SET root_folder_id = ? WHERE id = ?").run(app.folder, first);

    const response = await app.post("/movies/edit-selected/save", [named([first]), ["monitor", "false"]]);

    expect(app.fields(first)).toEqual({ monitor: 0, root_folder_id: app.folder, quality_profile_id: null });
    await app.post(undoPath(response));
    expect(app.fields(first).monitor).toBe(1);
  });

  test("a title of another library is left alone", async () => {
    const app = await boot();
    const [first = 0] = app.films;

    const response = await app.post("/movies/edit-selected/save", [named([first, app.album]), ["monitor", "false"]]);

    expect(said(response)).toContain("Updated 1 movie.");
    expect(app.fields(app.album).monitor).toBe(1);
    await app.post(undoPath(response));
  });

  test("a folder or profile that is not on offer changes nothing", async () => {
    const app = await boot();

    const response = await app.post("/movies/edit-selected/save", [
      named(app.films),
      ["rootFolderId", "999"],
      ["qualityProfileId", "x"],
    ]);

    expect(said(response)).toContain('"type":"info"');
    expect(app.fields(app.films[0] ?? 0).root_folder_id).toBeNull();
  });

  test("undo keeps what was changed again since, and is then no longer offered", async () => {
    const app = await boot();
    const [first = 0, second = 0] = app.films;
    const response = await app.post("/movies/edit-selected/save", [
      named([first, second]),
      ["rootFolderId", String(app.folder)],
    ]);
    const listed = await app.get("/recently-deleted");
    expect(listed.html).toContain("edited together");
    expect(listed.html).toContain("2 movies");
    app.db.query("UPDATE items SET root_folder_id = NULL WHERE id IN (?, ?)").run(first, second);

    const later = await app.get("/recently-deleted");
    expect(later.html).not.toContain("edited together");
    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain('"type":"info"');
  });

  test("undo survives a folder that was removed meanwhile", async () => {
    const app = await boot();
    const [first = 0] = app.films;
    const old = Number(
      app.db
        .query("INSERT INTO root_folders (module, path, created_at) VALUES ('movies', '/media/old', '2020-01-01')")
        .run().lastInsertRowid,
    );
    app.db.query("UPDATE items SET root_folder_id = ? WHERE id = ?").run(old, first);
    const response = await app.post("/movies/edit-selected/save", [
      named([first]),
      ["rootFolderId", String(app.folder)],
      ["monitor", "false"],
    ]);
    app.db.query("DELETE FROM root_folders WHERE id = ?").run(old);

    await app.post(undoPath(response));

    expect(app.fields(first)).toMatchObject({ monitor: 1, root_folder_id: app.folder });
  });
});

describe("deleting", () => {
  test("one undo brings all titles back, and files on disk stay", async () => {
    const app = await boot();
    const [first = 0, second = 0] = app.films;
    const file = putFile(app, first);

    const response = await app.post("/movies/delete-selected/confirm", [
      named([first, second, app.album]),
      ["filter", "wanted"],
    ]);

    expect(response.headers.get("location")).toBe("/movies?filter=wanted");
    expect(said(response)).toContain("Deleted 2 movies.");
    expect(app.titles()).toEqual(["Arrival 03", "Arrival Songs"]);
    expect(existsSync(file)).toBe(true);

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain("Restored 2 movies.");
    expect(app.titles()).toEqual(["Arrival 01", "Arrival 02", "Arrival 03", "Arrival Songs"]);
  });

  test("a title added again meanwhile does not hold up the others", async () => {
    const app = await boot();
    const [first = 0, second = 0] = app.films;
    const { provider_id: providerId } = app.db
      .query<{ provider_id: string }, [number]>("SELECT provider_id FROM items WHERE id = ?")
      .get(first) ?? { provider_id: "" };
    const response = await app.post("/movies/delete-selected/confirm", [named([first, second])]);
    const again = app.addMovie("Arrival again");
    app.db.query("UPDATE items SET provider_id = ? WHERE id = ?").run(providerId, again);

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain('"type":"error"');
    expect(said(undone)).toContain('Restored 1 movie. "Arrival 01" cannot come back');
    expect(app.titles()).toContain("Arrival 02");
  });

  test("files go to the recycle folder, and a title without files can be undone", async () => {
    const app = await boot();
    const [first = 0, second = 0, third = 0] = app.films;
    const files = [putFile(app, first), putFile(app, second)];

    const response = await app.post("/movies/delete-selected/confirm", [
      named([first, second, third]),
      ["deleteFiles", "on"],
    ]);

    expect(said(response)).toContain("Deleted 3 movies. Deleted files wait in the recycle folder for 7 days.");
    expect(said(response)).toContain('"href":"/recently-deleted"');
    expect(files.some((file) => existsSync(file))).toBe(false);
    const { html } = await app.get("/recently-deleted");
    expect(html).toContain("Arrival 01");
    expect(html).toContain("Arrival 02");
    expect(html).toContain("Arrival 03");
    // Undo entries outlive the apps of other tests, so the newest one is this deletion.
    const undo = [...html.matchAll(/action="(?<href>\/undo\/[^"]+)"/gu)].at(-1)?.groups?.href ?? "";
    await app.post(undo);
    expect(app.titles()).toContain("Arrival 03");
  });

  test("a title whose files cannot be recycled stays, and the others go", async () => {
    const app = await boot();
    const [first = 0, second = 0] = app.films;
    const file = putFile(app, first);
    // A file where the recycle folder should be.
    writeFileSync(path.join(app.root, ".cevarr-recycled"), "");

    const response = await app.post("/movies/delete-selected/confirm", [named([first, second]), ["deleteFiles", "on"]]);

    expect(said(response)).toContain('"type":"error"');
    expect(said(response)).toContain('Deleted "Arrival 02". "Arrival 01" was not deleted: ');
    expect(existsSync(file)).toBe(true);
    expect(app.titles()).toContain("Arrival 01");
    await app.post(undoPath(response));
    expect(app.titles()).toContain("Arrival 02");
  });
});

test("monitoring the selection keeps the view", async () => {
  const app = await boot();

  const response = await app.post(`/movies/${String(app.films[0])}/monitor`, [
    ...ticked(app.films),
    ["monitor", "false"],
    ["filter", "wanted"],
    ["query", "Arr"],
  ]);

  expect(response.headers.get("location")).toBe("/movies?filter=wanted&query=Arr");
  await app.post(undoPath(response));
});
