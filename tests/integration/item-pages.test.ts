/* eslint-disable import/max-dependencies -- the pages run over the real services */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  libraryFor,
  runMigrations,
} from "../../src/core";
import type { LibraryModule, LibraryRepository } from "../../src/core";
import { breadcrumbs } from "../fixtures/breadcrumbs";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { AlreadyGrabbedError } from "../../src/core/downloads/already-grabbed-error";
import { importPages, itemPages } from "../../src/ui/item-pages";
import { readFlash } from "../../src/ui/flash";
import { libraryListPage } from "../../src/ui/library-views";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { seedAlbum } from "../fixtures/music";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

type Pages = Parameters<typeof itemPages>[0];
type Grab = NonNullable<NonNullable<Parameters<typeof itemPages>[2]>["grab"]>;

interface Harness {
  readonly context: Pages;
  readonly directory: string;
  readonly add: (module: LibraryModule, title: string) => number;
  readonly get: (address: string) => Promise<Response>;
  readonly post: (address: string, fields?: Record<string, string>) => Promise<Response>;
}

function boot(module: LibraryModule, grab?: Grab): Harness {
  const database = createTestDatabase("cevarr-item-pages-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library: LibraryRepository = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const context: Pages = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    indexers: createIndexerRegistry(db, logger, settings),
    grabDecision: testGrabDecision(db),
    downloadsService: createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
      importPipeline: createImportPipeline({ db, downloads, library, settings }),
    }),
  };
  const app = itemPages(context, module, { grab }).use(importPages(context, module));
  return {
    context,
    directory,
    add: (itemModule, title) =>
      library.upsertItem({
        module: itemModule,
        type: libraryFor(itemModule).itemType,
        title,
        sortTitle: title,
        year: 2020,
        overview: "",
        posterPath: "",
        provider: "test",
        providerId: title,
        monitor: true,
        rootFolderId: null,
        folderPath: "",
      }).id,
    get: async (address): Promise<Response> => {
      const response = await app.handle(new Request(`http://localhost${address}`));
      return response;
    },
    post: async (address, fields = {}): Promise<Response> => {
      const response = await app.handle(
        new Request(`http://localhost${address}`, {
          method: "POST",
          body: new URLSearchParams(fields),
        }),
      );
      return response;
    },
  };
}

function flashOf(response: Response): string | undefined {
  return readFlash(response.headers.get("set-cookie"))?.message;
}

/** A release title each library accepts for its item. */
const ACCEPTED_TITLES: Readonly<Record<LibraryModule, string>> = {
  movies: "One.2020.1080p.WEB-DL",
  tv: "One.S01.1080p.WEB-DL",
  music: "Depeche Mode - Violator (1990) [FLAC]",
  ebooks: "Sabahattin Ali - Kurk Mantolu Madonna (EPUB)",
  audiobooks: "Sabahattin Ali - Kurk Mantolu Madonna [M4B]",
};

/** What the page says is lost, per library. */
const REMOVES: Readonly<Record<LibraryModule, string>> = {
  movies: "Removes this movie from Cevarr.",
  tv: "Removes this series from Cevarr, with its seasons and episodes.",
  music: "The album leaves the library and stays in the catalogue of its artist.",
  ebooks: "Removes this ebook from Cevarr. The audiobook of the same book is kept.",
  audiobooks: "Removes this audiobook from Cevarr. The ebook of the same book is kept.",
};

describe.each(["movies", "tv", "music"] as const)("item pages of %s", (module) => {
  const { basePath, noun } = libraryFor(module);

  test("edit saves only choices that are on offer", async () => {
    const { context, add, get, post } = boot(module);
    const id = add(module, "One");
    const folder = context.library.addRootFolder(module, "/library");
    const profile = context.releases.listQualityProfilesByMediaType(module)[0]?.id ?? 0;
    const address = `${basePath}/${String(id)}/edit`;

    const saved = await post(address, {
      monitor: "false",
      rootFolderId: String(folder.id),
      qualityProfileId: String(profile),
    });

    expect(saved.headers.get("location")).toBe(`${basePath}/${String(id)}`);
    expect(flashOf(saved)).toBe('Updated "One".');
    expect(context.library.findItemById(id)).toMatchObject({
      monitor: false,
      rootFolderId: folder.id,
    });
    expect(context.releases.findItemQualityProfile(id)?.id).toBe(profile);
    const form = await get(address);
    expect(await form.text()).toContain(`Edit ${noun}`);

    await post(address, { rootFolderId: "999", qualityProfileId: "999" });

    expect(context.library.findItemById(id)).toMatchObject({ monitor: false, rootFolderId: null });
    expect(context.releases.findItemQualityProfile(id)).toBeNull();
  });

  test("monitor changes and counts items of its own library only", async () => {
    const other = module === "movies" ? "tv" : "movies";
    const { context, add, post } = boot(module);
    const own = add(module, "One");
    const foreign = add(other, "Two");

    const changed = await post(`${basePath}/${String(own)}/monitor`, { monitor: "false" });
    const refused = await post(`${basePath}/${String(foreign)}/monitor`, { monitor: "false" });

    expect(flashOf(changed)).toBe(`Monitoring disabled for 1 ${noun}.`);
    expect(flashOf(refused)).toContain("for 0 ");
    expect(context.library.findItemById(own)?.monitor).toBe(false);
    expect(context.library.findItemById(foreign)?.monitor).toBe(true);
  });

  test("an item of another library is not found", async () => {
    const { add, get, post } = boot(module);
    const id = String(add(module === "movies" ? "tv" : "movies", "Two"));

    const answers = await Promise.all([
      get(`${basePath}/${id}/edit`),
      get(`${basePath}/${id}/delete`),
      get(`${basePath}/${id}/search`),
      get(`${basePath}/${id}/import`),
      post(`${basePath}/${id}/edit`, { monitor: "false" }),
      post(`${basePath}/${id}/delete`),
      post(`${basePath}/grab`, { itemId: id, title: "R", link: "magnet:?" }),
    ]);

    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    const missing = await get(`${basePath}/${id}/edit`);
    const page = await missing.text();
    expect(page.indexOf("is not in the library")).toBeLessThan(page.indexOf("Error 404"));
  });

  test("delete asks first and then removes the item", async () => {
    const { context, add, get, post } = boot(module);
    const id = add(module, "One");
    const address = `${basePath}/${String(id)}/delete`;

    const question = await get(address);
    const asked = await question.text();
    expect(asked).toMatch(/<h2 class="card__title visually-hidden">\s*One\s*<\/h2>/u);
    expect(breadcrumbs(asked).map(([href]) => href)).toEqual([
      basePath,
      `${basePath}/${String(id)}`,
    ]);
    expect(asked).toContain(REMOVES[module]);
    expect(asked).not.toContain("database");
    expect(context.library.findItemById(id)).not.toBeNull();

    const deleted = await post(address);
    expect(flashOf(deleted)).toBe('Deleted "One".');
    expect(context.library.findItemById(id)).toBeNull();
  });

  test("grab goes back to the search and says what happened", async () => {
    const grabbed: unknown[] = [];
    const { context, add, post } = boot(module, async (release) => {
      grabbed.push(release);
      await Promise.resolve();
    });
    const itemId = module === "music" ? seedAlbum(context.db, "Violator") : add(module, "One");
    const title = ACCEPTED_TITLES[module];
    const fields = { itemId: String(itemId), title, link: "magnet:?one" };

    const sent = await post(`${basePath}/grab`, { ...fields, indexerId: "4" });
    const unlinked = await post(`${basePath}/grab`, { ...fields, link: "" });

    expect(sent.headers.get("location")).toBe(`${basePath}/${String(itemId)}/search`);
    expect(flashOf(sent)).toBe(`Grabbed "${title}".`);
    expect(flashOf(unlinked)).toBe("That release has no link.");
    expect(grabbed).toEqual([{ itemId, releaseTitle: title, link: "magnet:?one", indexerId: 4 }]);
  });

  test("a grab that fails says why", async () => {
    let failure = new Error("connection refused");
    const { context, add, post } = boot(module, async () => {
      await Promise.reject(failure);
    });
    const itemId = module === "music" ? seedAlbum(context.db, "Violator") : add(module, "One");
    const fields = { itemId: String(itemId), title: ACCEPTED_TITLES[module], link: "magnet:?one" };

    const withoutClient = await post(`${basePath}/grab`, fields);
    context.downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:1",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const unreachable = await post(`${basePath}/grab`, fields);
    failure = new AlreadyGrabbedError();
    const twice = await post(`${basePath}/grab`, fields);

    const told = [withoutClient, unreachable, twice];
    expect(told.map(({ status }) => status)).toEqual([303, 303, 303]);
    const flashes = told.map((response) =>
      decodeURIComponent(response.headers.get("set-cookie") ?? ""),
    );
    expect(flashes[0]).toContain('"label":"Open download clients"');
    expect(flashes[1]).toContain('"label":"Open download clients"');
    expect(flashes[2]).toContain("is already in the queue. Nothing was sent twice.");
    expect(flashes[2]).toContain('"label":"Open queue"');
  });
});

describe("library list", () => {
  test("gives the table the whole card and keeps the search on one row", () => {
    const html = libraryListPage({
      title: "Movies",
      itemLabel: "movie",
      itemLabelPlural: "movies",
      module: "movies",
      filter: "all",
      query: null,
      items: [
        {
          id: 1,
          title: "One",
          year: 2020,
          status: "wanted",
          monitor: true,
          quality: null,
          mediaFileId: null,
        },
      ],
      total: 1,
      librarySize: 1,
      limit: 50,
      offset: 0,
      error: null,
    });

    expect(html).toContain('action="/movies/1/monitor" class="form form--wide mt-4"');
    expect(html).toContain('class="form form--inline" role="search"');
    expect(html).toContain('<th class="table__primary">Movie</th>');
  });
});

describe("importing a finished download by hand", () => {
  test("takes the files from the path that was entered", async () => {
    const { context, directory, add, get, post } = boot("movies");
    const { downloads, library } = context;
    const id = add("movies", "Film");
    const address = `/movies/${String(id)}/import`;
    const empty = await get(address);
    const shown = await empty.text();
    expect(shown).toContain("Nothing to import");
    expect(breadcrumbs(shown)).toEqual([
      ["/movies", "Movies"],
      [`/movies/${String(id)}`, "Film (2020)"],
    ]);

    const root = path.join(directory, "library");
    library.updateItemRootFolder(id, library.addRootFolder("movies", root).id);
    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:1",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = downloads.createDownload({
      itemId: id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Film.2020.1080p.WEB-GROUP",
      clientId: "a".repeat(40),
      category: "movies",
      status: "completed",
      size: 0,
      savePath: "/remote/film",
    });
    const form = await get(address);
    expect(await form.text()).toContain('value="/remote/film"');

    const downloadId = String(download.id);
    const wrong = await post(address, { downloadId, sourcePath: path.join(directory, "none") });
    expect(await wrong.text()).toContain("Import failed: No importable video files found");

    const source = path.join(directory, "moved");
    mkdirSync(source);
    writeFileSync(path.join(source, "Film.2020.1080p.WEB-GROUP.mkv"), "film");
    const imported = await post(address, { downloadId, sourcePath: source });

    expect(flashOf(imported)).toBe('Imported "Film".');
    expect(readdirSync(root)).toEqual(["Film (2020)"]);
  });
});

async function searchPage(
  module: LibraryModule,
  query: string,
): Promise<{ readonly chips: string[]; readonly rows: string[]; readonly html: string }> {
  const { context, add, get } = boot(module);
  const id = add(module, "Film");
  const profile = context.releases.listQualityProfilesByMediaType(module)[0]?.id ?? 0;
  context.releases.updateQualityProfile(profile, { languages: ["tr", "original"] });
  context.releases.setItemQualityProfile(id, profile);
  context.db.run("UPDATE items SET original_language = 'en' WHERE id = ?", [id]);
  const found = ["", "TURKISH.", "MULTi.", "GERMAN."].map((mark) => ({
    title: `Film.2020.${mark}1080p.WEB-DL.x264-GRP`,
    size: 1_000_000_000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: mark,
    indexer: "Indexer",
    category: null,
    publishDate: null,
    link: "magnet:?one",
  }));
  Object.assign(context.indexers, { search: async () => found });
  const answer = await get(`${libraryFor(module).basePath}/${String(id)}/search${query}`);
  const html = await answer.text();
  return {
    html,
    chips: [
      ...html.matchAll(
        /data-language="(?<key>[^"]*)"[^>]*>(?<label>[^<]*)<span[^>]*>(?<count>\d+)/gu,
      ),
    ].map(({ groups }) => `${groups?.key}: ${groups?.label?.trim()} ${groups?.count}`),
    rows: [...html.matchAll(/<tr data-languages="(?<keys>[^"]*)"/gu)].map(
      ({ groups }) => groups?.keys ?? "",
    ),
  };
}

test("manual search shows the publish day and keeps the exact time", async () => {
  const { context, add, get } = boot("movies");
  context.settings.set("general.timezone", "Europe/Istanbul");
  Object.assign(context.indexers, {
    search: async () => [
      {
        title: "One.2020.1080p.WEB-DL.x264-GRP",
        size: 1,
        seeders: 1,
        leechers: 0,
        peers: 1,
        infohash: null,
        guid: "one",
        indexer: "Indexer",
        category: null,
        publishDate: "2026-03-01T23:30:00.000Z",
        link: "magnet:?one",
      },
    ],
  });
  const answer = await get(`/movies/${String(add("movies", "One"))}/search?query=one`);

  expect(await answer.text()).toContain(
    '<time datetime="2026-03-01T23:30:00.000Z" title="2 Mar 2026, 02:30">2 Mar 2026</time>',
  );
});

test.each([
  ["movies", "One 2020"],
  ["tv", "One"],
  ["music", "One 2020"],
] as const)("manual search of %s starts with the title in the field", async (module, words) => {
  const { context, add, get } = boot(module);
  let searches = 0;
  Object.assign(context.indexers, {
    search: async () => {
      searches += 1;
      return [];
    },
  });
  const address = `${libraryFor(module).basePath}/${String(add(module, "One"))}/search`;

  const opened = await get(address);
  expect(await opened.text()).toContain(`value="${words}"`);
  expect(searches).toBe(0);

  const searched = await get(`${address}?query=other`);
  expect(await searched.text()).toContain('value="other"');
  expect(searches).toBe(1);
});

describe("language filter of the manual search", () => {
  test("offers the languages of the profile in its order", async () => {
    const { chips, rows, html } = await searchPage("movies", "?query=film");

    expect(chips).toEqual([
      ": All 4",
      "tr: Turkish 2",
      "original: Original (English) 2",
      "other: Other languages 1",
    ]);
    expect(rows.toSorted()).toEqual(["original", "other", "tr", "tr original"]);
    expect(html).toContain("Multi · may include Turkish");
  });

  test("shows release names whole and marks only the grab cell as actions", async () => {
    const { html } = await searchPage("movies", "?query=film");

    expect(html).toMatch(/<div class="table__long">\s*Film\.2020\./u);
    expect(html).not.toContain("table__truncate");
    expect(html.match(/<td class="table__actions">/gu)).toHaveLength(4);
  });

  test("is not there before a search, nor for music", async () => {
    const before = await searchPage("movies", "");
    const music = await searchPage("music", "?query=film");

    expect(before.chips).toEqual([]);
    expect(music.rows).toHaveLength(4);
    expect(music.chips).toEqual([]);
  });
});

describe("manual search with a failing or slow indexer", () => {
  const release = {
    title: "Film.2020.1080p.WEB-DL.x264-GRP",
    size: 1,
    seeders: 1,
    leechers: 0,
    peers: 1,
    infohash: null,
    guid: "one",
    indexer: "Indexer",
    category: null,
    publishDate: null,
    link: "magnet:?one",
  };
  const settings = '<a href="/settings?section=indexers">Settings → Indexers</a>';
  const searching = "Still searching &lt;One&gt;. Search again in a moment to add their releases.";
  type Report = (indexer: { readonly name: string }) => void;

  async function searched(
    failed: readonly string[],
    found: readonly (typeof release)[],
    {
      pending = [],
      again = false,
    }: { readonly pending?: readonly string[]; readonly again?: boolean } = {},
  ): Promise<string> {
    const { context, add, get } = boot("movies");
    Object.assign(context.indexers, {
      select: () => [{ name: "<One>" }, { name: "Two" }],
      search: async ({
        onFailure,
        onPending,
      }: {
        readonly onFailure?: Report;
        readonly onPending?: Report;
      }) => {
        for (const name of failed) {
          onFailure?.({ name });
        }
        for (const name of pending) {
          onPending?.({ name });
        }
        return found;
      },
    });
    const address = `/movies/${String(add("movies", "Film"))}/search`;
    const answer = await get(`${address}?query=film`);
    const shown = again ? await get(`${address}?results=film`) : answer;
    return shown.text();
  }

  test("names it above the empty state when nothing was found", async () => {
    const html = await searched(["<One>"], []);

    expect(html).toContain(`Search failed on &lt;One&gt;. Check ${settings}.`);
    expect(html).not.toContain("<One>");
    expect(html).toMatch(/role="alert">\s*Search failed on[\s\S]*No releases found/u);
    expect(html).not.toContain("aria-invalid");
  });

  test("names it beside the count when others answered", async () => {
    const html = await searched(["Two"], [release]);

    expect(html).toMatch(/1 release\s*<\/p>\s*<p class="release-tools__reason" role="status">/u);
    expect(html).toContain(`Search failed on Two. Check ${settings}.`);
    expect(html).not.toContain("aria-invalid");
  });

  test("does not say nothing matched when every indexer failed", async () => {
    const html = await searched(["<One>", "Two"], []);

    expect(html).toContain(`Search failed on &lt;One&gt;, Two. Check ${settings}.`);
    expect(html).not.toContain("Nothing matched");
    expect(html).not.toContain("No releases found");
    expect(html).toContain("No indexer answered, so there are no releases.");
  });

  test("names one that is still searching, also when the results are shown again", async () => {
    const first = await searched([], [release], { pending: ["<One>"] });
    const again = await searched([], [release], { pending: ["<One>"], again: true });

    expect(first).toContain("1 release");
    expect(first).toContain(searching);
    expect(again).toContain(searching);
  });

  test("does not say nothing matched while one is still searching", async () => {
    const html = await searched([], [], { pending: ["<One>"] });

    expect(html).toContain("No releases yet");
    expect(html).toContain(searching);
    expect(html).not.toContain("Nothing matched");
  });
});
