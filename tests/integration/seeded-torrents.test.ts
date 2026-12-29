import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImportMode } from "../../src/core/import/types";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const RELEASE = "Film.2020.1080p.WEB-DL.x264-GROUP";
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

interface Setup {
  readonly app: LibraryApp;
  readonly fake: FakeClient;
  readonly id: number;
  readonly downloadsFolder: string;
  readonly source: string;
  readonly change: (torrent: Readonly<Record<string, unknown>>) => void;
  readonly poll: () => Promise<void>;
  readonly libraryFile: () => string;
}

/** A film whose torrent is complete and still seeds. */
async function setup(
  choice: "false" | "seeded" | "true",
  { mode = "hardlink", library = "library" }: { readonly mode?: ImportMode; readonly library?: string } = {},
): Promise<Setup> {
  const directory = mkdtempSync(path.join(tmpdir(), "cevarr-seeded-"));
  const app = await bootLibraryApp();
  const fake = startFakeClient();
  cleanups.push(fake.stop, app.close, () => {
    rmSync(directory, { recursive: true, force: true });
  });
  app.settings.set("imports.removeTorrentAfterImport", choice);
  app.settings.set("imports.mode", mode);
  const downloadsFolder = path.join(directory, "downloads");
  const source = path.join(downloadsFolder, RELEASE, "Film.2020.1080p.mkv");
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, "film");

  const itemId = app.addMovie("Film");
  const root = app.library.addRootFolder("movies", path.join(directory, library));
  app.db.run("UPDATE items SET root_folder_id = ?, folder_path = '' WHERE id = ?", [root.id, itemId]);
  const client = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: fake.url,
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [{ remote: "/downloads", local: downloadsFolder }],
    enabled: true,
  });
  const { id } = app.downloads.createDownload({
    itemId,
    episodeId: null,
    indexerId: null,
    downloadClientId: client.id,
    releaseTitle: RELEASE,
    clientId: "film",
    category: "movies",
    status: "downloading",
    size: 0,
  });
  const change = (torrent: Readonly<Record<string, unknown>>): void => {
    fake.torrents.set("film", { ...fake.torrents.get("film"), ...torrent });
  };
  change({
    hash: "film",
    name: RELEASE,
    state: "stalledUP",
    progress: 1,
    ratio: 0.5,
    max_ratio: 1,
    save_path: "/downloads",
    content_path: `/downloads/${RELEASE}`,
  });
  return {
    app,
    fake,
    id,
    downloadsFolder,
    source,
    change,
    async poll(): Promise<void> {
      await app.downloadsService.poll();
    },
    libraryFile(): string {
      return app.db.query<{ path: string }, []>("SELECT path FROM media_files").get()?.path ?? "";
    },
  };
}

const DONE = { state: "stoppedUP", ratio: 1 };

describe("a torrent that finished seeding", () => {
  test.each(["hardlink", "copy"] as const)("is removed with its files after a %s", async (mode) => {
    const { app, fake, id, change, poll, libraryFile } = await setup("seeded", { mode });
    await poll();
    await poll();
    expect(app.downloads.findDownload(id)?.status).toBe("imported");
    expect(fake.deleted).toEqual([]);

    change(DONE);
    await poll();

    expect(fake.deletedFiles).toEqual(["film"]);
    expect(app.downloads.findDownload(id)?.status).toBe("imported");
    expect(readFileSync(libraryFile(), "utf8")).toBe("film");
    await poll();
    expect(app.downloads.findDownload(id)?.status).toBe("imported");
  });

  test("stays when it was stopped by hand", async () => {
    const { fake, change, poll } = await setup("seeded");
    await poll();
    change({ state: "stoppedUP" });
    await poll();

    expect(fake.deleted).toEqual([]);
  });

  test("stays when the choice is never", async () => {
    const { fake, source, change, poll } = await setup("false");
    await poll();
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual([]);
    expect(existsSync(source)).toBe(true);
  });

  test("does not wait when the choice is at once", async () => {
    const { fake, source, poll } = await setup("true");
    await poll();

    expect(fake.deleted).toEqual(["film"]);
    expect(existsSync(source)).toBe(false);
  });

  test("stays until it is imported", async () => {
    const { app, fake, change, poll } = await setup("seeded");
    app.settings.set("downloads.autoImport", "false");
    change(DONE);
    await poll();
    await poll();

    expect(fake.deleted).toEqual([]);
  });

  test("goes after a manual import of its files", async () => {
    const { app, fake, id, source, change, poll } = await setup("seeded");
    app.settings.set("downloads.autoImport", "false");
    await poll();
    await app.downloadsService.importDownload(id, { sourcePath: path.dirname(source) });
    change(DONE);
    await poll();

    expect(fake.deletedFiles).toEqual(["film"]);
  });

  test("stays when other files were imported in its place", async () => {
    const { app, fake, id, downloadsFolder, change, poll } = await setup("seeded");
    app.settings.set("downloads.autoImport", "false");
    await poll();
    const other = path.join(downloadsFolder, "Other", "Film.2020.1080p.mkv");
    mkdirSync(path.dirname(other));
    writeFileSync(other, "other film");
    await app.downloadsService.importDownload(id, { sourcePath: path.dirname(other) });
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual([]);
  });

  test("stays when its files are gone from the library", async () => {
    const { app, fake, change, poll } = await setup("seeded");
    await poll();
    app.db.run("DELETE FROM media_files");
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual([]);
  });

  test("leaves files that another torrent uses", async () => {
    const { fake, change, poll } = await setup("seeded");
    await poll();
    change(DONE);
    fake.torrents.set("again", { ...fake.torrents.get("film"), hash: "again", state: "uploading" });
    await poll();

    expect(fake.deleted).toEqual(["film"]);
    expect(fake.deletedFiles).toEqual([]);
  });

  test("leaves files that are the library's own", async () => {
    const { app, fake, source, change, poll } = await setup("seeded");
    await poll();
    app.db.run("UPDATE media_files SET path = ?", [source]);
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual(["film"]);
    expect(fake.deletedFiles).toEqual([]);
  });

  test("leaves the only copy when the library has it under another path", async () => {
    const { app, fake, downloadsFolder, source, change, poll, libraryFile } = await setup("seeded");
    await poll();
    rmSync(libraryFile());
    // The same folder by another name, as with a second mount.
    const alias = path.join(path.dirname(downloadsFolder), "alias");
    await Bun.$`ln -s ${downloadsFolder} ${alias}`.quiet();
    app.db.run("UPDATE media_files SET path = ?", [path.join(alias, RELEASE, path.basename(source))]);
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual(["film"]);
    expect(fake.deletedFiles).toEqual([]);
  });

  test("stays while its client is disabled", async () => {
    const { app, fake, change, poll } = await setup("seeded");
    await poll();
    app.db.run("UPDATE download_clients SET enabled = 0");
    change(DONE);
    await poll();

    expect(fake.deleted).toEqual([]);
  });
});

test.each([
  ["seeded", "seeded"],
  ["true", "true"],
  ["false", "false"],
  ["teleport", "false"],
])("the choice %s is stored as %s", async (chosen, stored) => {
  const { app } = await setup("false");
  await app.post("/settings/download-clients/auto-import", [["removeTorrentAfterImport", chosen]]);

  expect(app.settings.get("imports.removeTorrentAfterImport")).toBe(stored);
  const { html } = await app.get("/settings?section=download-clients");
  expect(html).toMatch(new RegExp(`<option value="${stored}" selected`, "u"));
});
