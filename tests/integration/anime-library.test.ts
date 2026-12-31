/* eslint-disable import/max-dependencies -- boots the whole app */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import path from "node:path";
import { createLogger, loadConfig, runMigrations } from "../../src/core";
import { createCevarrApp } from "../../src/create-app";
import { ALL_MODULES } from "../../src/modules";
import { readFlash } from "../../src/ui/flash";
import { createTestDatabase } from "../fixtures/database";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

async function boot(modules: readonly string[]): Promise<LibraryApp> {
  const booted = await bootLibraryApp({ modules });
  cleanups.push(booted.close);
  return booted;
}

/** TMDB with one series, number 77, that has no seasons. */
function fakeTmdb(): void {
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      // eslint-disable-next-line eslint/require-await -- stands in for fetch
      async (): Promise<Response> =>
        Response.json({ id: 77, name: "Frieren", first_air_date: "2023-09-29", overview: "", seasons: [] }),
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    network.mockRestore();
  });
}

const ADD_FORM = [
  ["title", "Frieren"],
  ["monitor", "true"],
  ["rootFolderId", ""],
  ["qualityProfileId", ""],
] as const;

describe("a series is in TV or in Anime", () => {
  test.each([
    ["tv", "anime", "TV"],
    ["anime", "tv", "Anime"],
  ] as const)("one added to %s cannot be added to %s", async (first, second, place) => {
    fakeTmdb();
    const { db, settings, library, get, post } = await boot(["tv", "anime"]);
    settings.set("metadata.tmdbApiKey", "test-key");

    const added = await post(`/${first}/add/77/configure`, ADD_FORM);
    expect(added.status).toBe(303);
    const item = library.findItemByProvider("tmdb", "77", "series");
    expect(item?.module).toBe(first);

    const page = await get(`/${second}/add/77/configure`);
    expect(page.status).toBe(409);
    expect(page.html).toContain(`is already in ${place}, and a series can be in one library only.`);
    expect(page.html).toContain(`href="/${first}/${String(item?.id)}"`);

    const refused = await post(`/${second}/add/77/configure`, ADD_FORM);
    expect(refused.status).toBe(409);
    expect(library.findItemByProvider("tmdb", "77", "series")).toEqual(item);
    expect(db.query("SELECT COUNT(*) FROM items").values()).toEqual([[1]]);
  });

  test("the page has no link to a library whose module is off", async () => {
    const { db, addSeries, get } = await boot(["anime"]);
    const id = addSeries("Frieren");
    db.run("UPDATE items SET provider_id = '77' WHERE id = ?", [id]);

    const page = await get("/anime/add/77/configure");

    expect(page.status).toBe(409);
    expect(page.html).not.toContain('href="/tv');
  });

  test("a movie with the same TMDB number does not block an anime series", async () => {
    const { db, addMovie, get } = await boot(["anime", "movies"]);
    db.run("UPDATE items SET provider_id = '77' WHERE id = ?", [addMovie("Heat")]);

    const page = await get("/anime/add/77/configure");

    expect(page.status).not.toBe(409);
    expect(page.html).not.toContain("has the same TMDB number");
  });
});

describe("settings", () => {
  const PAGES = ["root-folders", "quality-profiles", "indexers", "modules", "download-clients"].map(
    (section) => `/settings?section=${section}`,
  );

  test.each([
    { modules: ["tv", "movies"], named: false },
    { modules: ["tv", "anime"], named: true },
  ])("name anime $named with $modules", async ({ modules, named }) => {
    const { get } = await boot(modules);

    const pages = await Promise.all(["/scan", ...PAGES].map(async (page) => get(page)));

    expect(pages.map(({ status }) => status)).toEqual(pages.map(() => 200));
    expect(pages.map(({ html }) => /Anime|"anime"|\/anime/u.test(html))).toEqual(pages.map(() => named));
  });

  test("a client keeps the category of a library that is off", async () => {
    const { downloads, post } = await boot(["tv"]);
    const { id } = downloads.createDownloadClient({
      name: "Client",
      type: "qbittorrent",
      baseUrl: "http://client.test",
      username: "",
      password: "",
      categoryMap: [
        { module: "tv", category: "shows" },
        { module: "anime", category: "cartoons" },
      ],
      pathMapping: [],
      enabled: true,
    });

    const saved = await post(`/settings/download-clients/${String(id)}/edit`, [
      ["name", "Client"],
      ["baseUrl", "http://client.test"],
      ["enabled", "on"],
      ["categoryTv", "series"],
    ]);

    expect(saved.status).toBe(303);
    expect(readFlash(saved.headers.get("set-cookie"))?.type).toBe("success");
    expect(downloads.findDownloadClient(id)?.categoryMap).toEqual([
      { module: "tv", category: "series" },
      { module: "anime", category: "cartoons" },
    ]);
  });
});

test.each([
  { modules: ["tv"], waits: false },
  { modules: ["tv", "anime"], waits: true },
])("a first start leaves anime unticked; choosing $modules asks for a restart: $waits", async ({ modules, waits }) => {
  const { db, directory, close } = createTestDatabase("cevarr-anime-setup-");
  cleanups.push(close);
  runMigrations(db, loadCoreMigrations());
  const { app, mediaServers, scheduler } = createCevarrApp({
    config: loadConfig({ env: { CEVARR_DATA_DIR: directory }, moduleIds: ALL_MODULES.map(({ id }) => id) }),
    logger: createLogger({ level: "error", sink: discardLogLine }),
    db,
    version: "0.0.0",
    publicDir: path.join(import.meta.dir, "../../public"),
  });
  cleanups.push(async () => {
    mediaServers.stop();
    await scheduler.stop();
  });

  const setup = await app.handle(new Request("http://localhost/setup"));
  const html = await setup.text();
  const ticked = [...html.matchAll(/<input[^>]*name="modules"[^>]*>/gu)].map(([input]) => [
    /value="(?<id>[^"]*)"/u.exec(input)?.groups?.id,
    input.includes("checked"),
  ]);
  expect(ticked).toEqual(ALL_MODULES.map(({ id }) => [id, id !== "anime"]));

  const passphrase = "correct-horse";
  const form = new URLSearchParams({ username: "admin", password: passphrase });
  for (const id of modules) {
    form.append("modules", id);
  }
  const created = await app.handle(new Request("http://localhost/setup", { method: "POST", body: form }));
  const cookie = created.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  const done = await app.handle(new Request("http://localhost/setup/complete", { headers: { cookie } }));

  const confirmation = await done.text();
  expect(confirmation).toContain("Admin created");
  expect(confirmation.includes("Anime starts after a restart.")).toBe(waits);
});
