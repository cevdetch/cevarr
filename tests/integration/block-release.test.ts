/* eslint-disable import/max-dependencies -- the queue, undo, settings and history pages run together */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createDownloadService } from "../../src/core/downloads/service";
import { createImportPipeline } from "../../src/core/import/service";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import type { IndexerRegistry } from "../../src/core/indexers/registry";
import type { Release } from "../../src/core/indexers/types";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { runMigrations } from "../../src/core/migrations";
import { createReleasesRepository } from "../../src/core/releases/repository";
import { createSettingsService } from "../../src/core/settings";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { createApp, createSeenReleases } from "../../src/core";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { startFakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const client = startFakeClient();
const databases: TestDatabase[] = [];

afterEach(() => {
  client.reset();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

afterAll(async () => {
  await client.stop();
});

const PAST = "2020-01-05";

function release(title: string, hash: number): Release {
  return {
    title,
    size: 1_500_000_000,
    seeders: 20,
    leechers: 1,
    peers: 21,
    infohash: null,
    guid: title,
    indexer: "Fake",
    category: null,
    publishDate: PAST,
    link: `magnet:?xt=urn:btih:${String(hash).padStart(40, "0")}`,
  };
}

const OLD_HASH = "a".repeat(40);
const FILM = "Film.2020.1080p.BluRay.x264-OLD";
const OTHER_FILM = release("Film.2020.1080p.WEB-DL.x264-NEW", 7);

interface Options {
  readonly releases?: readonly Release[];
  readonly searchFails?: boolean;
  readonly timezone?: string;
  readonly removalFails?: boolean;
}

interface Pressed {
  readonly status: number;
  readonly type: string;
  readonly message: string;
  readonly undo: string | undefined;
}

type Harness = ReturnType<typeof build>;

// eslint-disable-next-line typescript/explicit-function-return-type -- the harness is inferred
function build(options: Options) {
  const database = createTestDatabase("cevarr-block-release-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: options.timezone ?? "UTC" },
    { key: "downloads.defaultClient", default: "1" },
    { key: "downloads.delayMinutes", default: "0" },
    { key: "indexers.maxConcurrentSearches", default: "3" },
  ]);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const words: string[] = [];
  const registry = createIndexerRegistry(db, logger, settings);
  registry.add({
    name: "Fake",
    url: "http://localhost:1",
    apiKey: null,
    enabled: true,
    priority: 0,
    mediaScope: "both",
    rateLimitMs: 0,
  });
  const indexers: IndexerRegistry = {
    ...registry,
    enabled: () => registry.enabled(),
    select: (module) => registry.select(module),
    search: async ({ query }): Promise<Release[]> => {
      words.push(query);
      if (options.searchFails === true) {
        throw new Error("indexer down");
      }
      return [...(options.releases ?? [release(FILM, 6), OTHER_FILM])];
    },
  };
  const { id: downloadClientId } = downloads.createDownloadClient({
    name: "Test Client",
    type: "qbittorrent",
    baseUrl: client.url,
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
  });
  const queueService =
    options.removalFails === true
      ? {
          ...downloadsService,
          remove: async (): Promise<never> => {
            throw new Error("removal failed");
          },
        }
      : downloadsService;
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService,
      metadata: createTmdbClient({ db, settings, logger }),
      nav: [],
      modules: [],
    }),
  );
  app.use(
    downloadsRoutes({
      logger,
      settings,
      library,
      downloads,
      downloadsService: queueService,
      search: {
        db,
        indexers,
        grabDecision: testGrabDecision(db, indexers),
        seenReleases: createSeenReleases(db),
      },
    }),
  );

  function insert(table: string, row: Record<string, string | number | null>): number {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    return Number(db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  function addItem(module: "tv" | "movies", title: string, monitor = true): number {
    return insert("items", {
      module,
      type: module === "tv" ? "series" : "movie",
      title,
      sort_title: title,
      year: 2020,
      overview: "",
      provider: "tmdb",
      provider_id: `${module}-${title}`,
      folder_path: `/media/${title}`,
      status: "missing",
      monitor: monitor ? 1 : 0,
      created_at: PAST,
      updated_at: PAST,
    });
  }

  /** A download of the queue with its torrent in the client. */
  function addDownload(
    itemId: number | null,
    { title = FILM, episodeId = null as number | null, status = "downloading" } = {},
  ): number {
    client.torrents.set(OLD_HASH, {
      hash: OLD_HASH,
      name: title,
      state: "downloading",
      progress: 0.5,
      magnet_uri: `magnet:?xt=urn:btih:${OLD_HASH}`,
      category: "movies",
      save_path: "/downloads",
      auto_tmm: false,
    });
    return downloads.createDownload({
      itemId,
      episodeId,
      indexerId: null,
      downloadClientId,
      releaseTitle: title,
      clientId: OLD_HASH,
      category: "movies",
      status,
      size: 0,
    }).id;
  }

  async function press(path: string, form?: Readonly<Record<string, string>>): Promise<Pressed> {
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
      }),
    );
    const cookie = response.headers.get("set-cookie") ?? "";
    const raw = /cevarr_flash=(?<value>[^;]*)/u.exec(cookie)?.groups?.value;
    const flash =
      raw === undefined
        ? { type: "", message: "", action: undefined }
        : (JSON.parse(decodeURIComponent(raw)) as {
            type: string;
            message: string;
            action?: { href: string };
          });
    return {
      status: response.status,
      type: flash.type,
      message: flash.message,
      undo: flash.action?.href,
    };
  }

  const page = async (path: string): Promise<string> => {
    const response = await app.handle(new Request(`http://localhost${path}`));
    return response.text();
  };

  const blocked = (): readonly string[] =>
    releases.listBlocklist().map((entry) => entry.release_title);

  const grabbed = (itemId: number): readonly string[] =>
    downloads
      .listDownloadsByItem(itemId)
      .filter((row) => row.status !== "deleted")
      .map((row) => row.releaseTitle);

  const events = (): readonly string[] =>
    db
      .query<{ event_type: string }, []>("SELECT event_type FROM history ORDER BY id")
      .all()
      .map((row) => row.event_type);

  return {
    db,
    downloads,
    releases,
    words,
    insert,
    addItem,
    addDownload,
    press,
    page,
    blocked,
    grabbed,
    events,
  };
}

function boot(options: Options = {}): Harness {
  return build(options);
}

const remove = (id: number): string => `/queue/${String(id)}/delete`;
const TICKED = { block: "true" };

function disable(h: Harness): void {
  const [own] = h.downloads.listDownloadClients();
  h.downloads.updateDownloadClient(own?.id ?? 0, { enabled: false });
}

describe("blocking when the download client cannot take it", () => {
  const BLOCK = /<button(?=[^>]*\sdisabled)[^>]*>\s*Block and search again/u;
  const TICK = /<input(?=[^>]*name="block")(?=[^>]*\sdisabled)[^>]*>/u;
  const REMOVE = /<button(?![^>]*\sdisabled)[^>]*>\s*Remove\s*</u;

  test("disables both ways of blocking when no client is enabled", async () => {
    const h = boot();
    h.addDownload(h.addItem("movies", "Film"), { status: "failed" });
    h.addDownload(h.addItem("movies", "Other"), { status: "downloading" });
    disable(h);

    const html = await h.page("/queue");

    expect(html).toMatch(BLOCK);
    expect(html).toMatch(/aria-describedby="no-client-reason"[^>]*>\s*Block and search again/u);
    expect(html).toMatch(TICK);
    expect(html).toMatch(/aria-describedby="no-client-reason block-\d+-help"/u);
    expect(html).toMatch(REMOVE);
  });

  test("disables blocking for a row whose own client is disabled, and says why", async () => {
    const h = boot();
    const failed = h.addDownload(h.addItem("movies", "Film"), { status: "failed" });
    const running = h.addDownload(h.addItem("movies", "Other"), { status: "downloading" });
    disable(h);
    h.downloads.createDownloadClient({
      name: "Second",
      type: "qbittorrent",
      baseUrl: "http://localhost:1",
      username: "admin",
      password: "admin",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });

    const html = await h.page("/queue");

    expect(html).toMatch(BLOCK);
    expect(html).toContain(`aria-describedby="client-reason-${String(failed)}"`);
    expect(html).toMatch(TICK);
    expect(html).toMatch(/Cannot block: its download client is disabled/u);
    expect(html).toContain(`block-${String(running)}-help`);
    expect(html).toMatch(REMOVE);
  });

  test("leaves blocking on with a working client", async () => {
    const h = boot();
    h.addDownload(h.addItem("movies", "Film"), { status: "failed" });

    const html = await h.page("/queue");

    expect(html).not.toMatch(BLOCK);
    expect(html).not.toMatch(TICK);
  });
});

describe("removal from the queue", () => {
  test("offers an unticked box that works without JavaScript, and links the blocked releases", async () => {
    const h = boot();
    const id = h.addDownload(h.addItem("movies", "Film"));

    const html = await h.page("/queue");

    const box = new RegExp(`<input[^>]*id="block-${String(id)}"[^>]*>`, "u").exec(html)?.[0] ?? "";
    expect(box).toContain('type="checkbox"');
    expect(box).toContain('name="block"');
    expect(box).not.toContain("checked");
    expect(html).toContain("Block this release and search again");
    expect(html).toContain('href="/settings?section=blocklist"');
    expect(html).toContain("Blocked releases");
  });

  test("gives a failed download blocking and searching again as an action of its own", async () => {
    const h = boot();
    const title = 'Film."<b>".2020';
    const id = h.addDownload(h.addItem("movies", "Film"), { title, status: "failed" });

    const html = await h.page("/queue");

    const forms = html.split("<form").filter((part) => part.includes(`action="${remove(id)}"`));
    const own = forms.find((part) => part.includes("Block and search again")) ?? "";
    const plain = forms.find((part) => part.includes(">Remove</button>")) ?? "";
    expect(forms).toHaveLength(2);
    expect(own).toContain('name="block" value="true" type="hidden"');
    expect(own).toContain('data-confirm="Block and search again?"');
    expect(own).toContain(
      'data-confirm-detail="This release will not be grabbed again. Cevarr then searches for another one.\nThe torrent is removed from your download client.',
    );
    expect(plain).not.toContain("will not be grabbed again. Cevarr then");
    expect(own).toContain('data-confirm-release="Film.&quot;&lt;b&gt;&quot;.2020"');
    expect(plain).not.toContain('name="block"');
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("Block this release and search again");
  });

  test("folds the explanation away, one line for each action", async () => {
    const h = boot();
    h.addDownload(h.addItem("movies", "Film"));

    const html = await h.page("/queue");

    expect(html).toContain('<details class="queue__help">');
    expect(html).toContain("<summary>What these actions do</summary>");
    expect(html).toMatch(/<li>\s*Pause: /u);
    expect(html).toMatch(/<li>\s*Block and search again: /u);
    expect(html).not.toContain("queue__help-wide");
  });

  test("without the tick blocks and searches nothing", async () => {
    const h = boot();
    const item = h.addItem("movies", "Film");
    const id = h.addDownload(item);

    const result = await h.press(remove(id));

    expect(result.message).toBe(`${FILM} removed from the queue.`);
    expect(result.type).toBe("info");
    expect(h.blocked()).toEqual([]);
    expect(h.words).toEqual([]);
    expect(h.events()).toEqual(["removed"]);
    expect(h.grabbed(item)).toEqual([]);
  });

  test("with the tick blocks the release and grabs another one", async () => {
    const h = boot();
    const item = h.addItem("movies", "Film");
    const id = h.addDownload(item);

    const result = await h.press(remove(id), TICKED);

    expect(result.status).toBe(303);
    expect(result.type).toBe("success");
    expect(result.message).toStartWith(
      `${FILM} removed from the queue. The release is now blocked. Found 2 releases. Grabbed ${OTHER_FILM.title}.`,
    );
    expect(result.message).toContain("Undo restores the download and unblocks the release");
    expect(result.message).toContain("does not remove the new download");
    expect(h.releases.listBlocklist()).toMatchObject([
      { item_id: item, release_title: FILM, reason: "Blocked when removed from the queue" },
    ]);
    expect(h.grabbed(item)).toEqual([OTHER_FILM.title]);
    expect(h.events()).toContain("release_blocked");
    expect(await h.page("/history")).toContain("Release blocked");
  });

  test("searches only the episode of the download", async () => {
    const h = boot({
      releases: [
        release("Show.S01E01.1080p.WEB-DL.x264-NEW", 1),
        release("Show.S01E02.1080p.WEB-DL.x264-NEW", 2),
      ],
    });
    const show = h.addItem("tv", "Show");
    h.insert("series", { item_id: show, network: "", status: "" });
    const season = h.insert("seasons", {
      series_id: show,
      season_number: 1,
      title: "Season 1",
      monitored: 1,
    });
    const [first] = [1, 2].map((number) =>
      h.insert("episodes", {
        series_id: show,
        season_id: season,
        episode_number: number,
        title: `Episode ${String(number)}`,
        air_date: PAST,
        monitored: 1,
      }),
    );
    const id = h.addDownload(show, {
      title: "Show.S01E01.1080p.WEB-DL.x264-OLD",
      episodeId: first ?? null,
    });

    await h.press(remove(id), TICKED);

    expect(h.grabbed(show)).toEqual(["Show.S01E01.1080p.WEB-DL.x264-NEW"]);
    expect(h.words.every((word) => word.includes("S01E01"))).toBe(true);
  });

  test("searches the season of a pack and leaves other seasons alone", async () => {
    const h = boot({
      releases: [
        release("Show.S01E01.1080p.WEB-DL.x264-NEW", 1),
        release("Show.S02E01.1080p.WEB-DL.x264-NEW", 2),
      ],
    });
    const show = h.addItem("tv", "Show");
    h.insert("series", { item_id: show, network: "", status: "" });
    for (const number of [1, 2]) {
      const season = h.insert("seasons", {
        series_id: show,
        season_number: number,
        title: `Season ${String(number)}`,
        monitored: 1,
      });
      h.insert("episodes", {
        series_id: show,
        season_id: season,
        episode_number: 1,
        title: "Episode 1",
        air_date: PAST,
        monitored: 1,
      });
    }
    const id = h.addDownload(show, { title: "Show.S02.1080p.WEB-DL.x264-OLD" });

    await h.press(remove(id), TICKED);

    expect(h.grabbed(show)).toEqual(["Show.S02E01.1080p.WEB-DL.x264-NEW"]);
  });

  test("keeps its undo when the release cannot be blocked", async () => {
    const h = boot();
    const id = h.addDownload(h.addItem("movies", "Film"));
    h.db
      .query(
        "CREATE TRIGGER no_block BEFORE INSERT ON blocklist BEGIN SELECT RAISE(ABORT, 'busy'); END",
      )
      .run();

    const result = await h.press(remove(id), TICKED);

    expect(result.type).toBe("error");
    expect(result.message).toContain("could not be blocked");
    expect(result.undo).toStartWith("/undo/");
    expect(h.words).toEqual([]);
  });

  test("that fails blocks and searches nothing", async () => {
    const h = boot({ removalFails: true });
    const id = h.addDownload(h.addItem("movies", "Film"));

    const result = await h.press(remove(id), TICKED);

    expect(result.status).toBe(500);
    expect(h.blocked()).toEqual([]);
    expect(h.words).toEqual([]);
  });

  test("stands with its block when the search fails", async () => {
    const h = boot({ searchFails: true });
    const item = h.addItem("movies", "Film");
    const id = h.addDownload(item);

    const result = await h.press(remove(id), TICKED);

    // The block stands: only the search is still to be done.
    expect(result.type).toBe("info");
    expect(result.undo).toStartWith("/undo/");
    expect(result.message).toContain("removed from the queue. The release is now blocked.");
    expect(result.message).toContain("Search failed");
    expect(result.message).not.toContain("new download");
    expect(h.blocked()).toEqual([FILM]);
    expect(h.downloads.findDownload(id)?.status).toBe("deleted");
  });

  test("says when the client kept the torrent", async () => {
    const h = boot();
    const id = h.addDownload(h.addItem("movies", "Film"));
    client.reachable = false;

    const result = await h.press(remove(id), TICKED);

    expect(result.message).toContain("could not be reached, so the torrent is still there");
    expect(result.message).toContain("The release is now blocked.");
    expect(result.type).toBe("error");
  });

  test("does not search for something that is not monitored", async () => {
    const h = boot();
    const id = h.addDownload(h.addItem("movies", "Film", false));

    const result = await h.press(remove(id), TICKED);

    expect(result.message).toContain("Nothing wanted here: the movie is not monitored.");
    expect(h.words).toEqual([]);
    expect(h.blocked()).toEqual([FILM]);
  });

  test("of an imported download changes nothing", async () => {
    const h = boot();
    const item = h.addItem("movies", "Film");
    h.insert("media_files", {
      item_id: item,
      path: "/media/Film/film.mkv",
      relative_path: "film.mkv",
      size: 1,
      quality: "1080p WEB-DL",
      imported_at: PAST,
    });
    const id = h.addDownload(item, { status: "imported" });

    const result = await h.press(remove(id), TICKED);

    expect(result.message).toContain("was not removed: it is imported now.");
    expect(h.words).toEqual([]);
    expect(h.blocked()).toEqual([]);
    expect(h.db.query("SELECT COUNT(*) AS n FROM media_files").get()).toEqual({ n: 1 });
  });

  test("of a download without a library item searches nothing", async () => {
    const h = boot();
    const id = h.addDownload(null);

    const result = await h.press(remove(id), TICKED);

    expect(result.message).toContain("Nothing was searched for: no library item is linked to it.");
    expect(h.words).toEqual([]);
    expect(h.blocked()).toEqual([FILM]);
  });

  test("of an unknown download changes nothing", async () => {
    const h = boot();

    const result = await h.press(remove(999), TICKED);

    expect(result.status).toBe(404);
    expect(h.blocked()).toEqual([]);
    expect(h.words).toEqual([]);
  });
});

describe("undo of a removal that blocked the release", () => {
  test("restores the download, unblocks, and keeps what was grabbed", async () => {
    const h = boot();
    const item = h.addItem("movies", "Film");
    const id = h.addDownload(item);
    const removed = await h.press(remove(id), TICKED);

    const undone = await h.press(removed.undo ?? "");

    expect(h.blocked()).toEqual([]);
    expect(h.downloads.findDownload(id)?.status).toBe("downloading");
    expect(h.grabbed(item).toSorted()).toEqual([FILM, OTHER_FILM.title].toSorted());
    expect(undone.message).toContain("restored to the queue and unblocked");
    expect(undone.message).toContain(`${OTHER_FILM.title}) was not removed`);
    expect(h.events()).toContain("release_unblocked");
  });

  test("leaves a block that was there before", async () => {
    const h = boot({ releases: [] });
    const item = h.addItem("movies", "Film");
    h.releases.addToBlocklist({
      itemId: item,
      releaseTitle: FILM,
      indexerId: null,
      reason: "Download failed",
    });
    const id = h.addDownload(item, { status: "failed" });

    const removed = await h.press(remove(id), TICKED);
    expect(removed.message).toContain("The release was already blocked.");
    expect(removed.message).not.toContain("unblocks");
    await h.press(removed.undo ?? "");

    expect(h.releases.listBlocklist()).toMatchObject([{ reason: "Download failed" }]);
    expect(h.blocked()).toEqual([FILM]);
  });

  test("keeps the block while the download cannot be restored", async () => {
    const h = boot({ releases: [] });
    const id = h.addDownload(h.addItem("movies", "Film"));
    const removed = await h.press(remove(id), TICKED);
    client.reachable = false;

    const refused = await h.press(removed.undo ?? "");
    expect(h.blocked()).toEqual([FILM]);
    client.reachable = true;
    await h.press(refused.undo ?? "");

    expect(h.blocked()).toEqual([]);
  });
});

describe("blocked releases", () => {
  const SECTION = "/settings?section=blocklist";

  test("has an empty state", async () => {
    const html = await boot().page(SECTION);

    expect(html).toContain("Blocked releases");
    expect(html).toContain("No blocked releases.");
    expect(html).not.toContain("Blocklist");
    expect(html).not.toContain("blocklisted");
  });

  test("lists release, title, reason and local date, all escaped", async () => {
    const h = boot({ timezone: "Europe/Istanbul" });
    const item = h.addItem("movies", "A <Film>");
    h.releases.addToBlocklist({
      itemId: item,
      releaseTitle: "Bad<script>",
      indexerId: null,
      reason: "No <peers>",
    });
    h.db.query("UPDATE blocklist SET created_at = ?").run("2026-01-01T22:30:00.000Z");

    const html = await h.page(SECTION);

    expect(html).toContain("Bad&lt;script&gt;");
    expect(html).toContain("A &lt;Film&gt;");
    expect(html).toContain("No &lt;peers&gt;");
    expect(html).toContain(`href="/movies/${String(item)}"`);
    expect(html).toContain("2 Jan 2026");
    expect(html).toContain("Unblock");
    expect(html).not.toContain("<script>Bad");
  });

  test("shows a long list in pages", async () => {
    const h = boot();
    for (let index = 1; index <= 60; index += 1) {
      h.releases.addToBlocklist({
        itemId: null,
        releaseTitle: `Release.${String(index).padStart(3, "0")}.END`,
        indexerId: null,
        reason: "Bad",
      });
    }

    const first = await h.page(SECTION);
    const second = await h.page(`${SECTION}&page=2`);
    const beyond = await h.page(`${SECTION}&page=99`);

    expect(first.match(/>Unblock<\/button>/gu)).toHaveLength(50);
    expect(first).toContain("Release.060.END");
    expect(first).not.toContain("Release.010.END");
    expect(second).toContain("Release.010.END");
    expect(beyond).toContain("Release.010.END");
    expect(first).toContain(`href="${SECTION.replace("&", "&amp;")}&amp;page=2"`);
  });

  test("unblock grabs nothing and can be undone", async () => {
    const h = boot();
    h.releases.addToBlocklist({ itemId: null, releaseTitle: FILM, indexerId: null, reason: "Bad" });
    h.db.query("UPDATE blocklist SET created_at = ?").run("2020-02-02T00:00:00.000Z");
    const [entry] = h.releases.listBlocklist();

    const result = await h.press(`/settings/blocklist/${String(entry?.id)}/remove`);

    expect(result.message).toBe(`${FILM} unblocked. Nothing was grabbed.`);
    expect(h.blocked()).toEqual([]);
    expect(h.words).toEqual([]);
    const undone = await h.press(result.undo ?? "");
    expect(undone.message).toBe(`${FILM} blocked again.`);
    expect(h.releases.listBlocklist()).toMatchObject([{ created_at: "2020-02-02T00:00:00.000Z" }]);
    expect(h.events()).toEqual(["release_unblocked", "release_blocked", "undone"]);
  });

  test("says when the release is still blocked by another entry", async () => {
    const h = boot();
    for (const reason of ["First", "Second"]) {
      h.releases.addToBlocklist({ itemId: null, releaseTitle: FILM, indexerId: null, reason });
    }
    const [entry] = h.releases.listBlocklist();

    const result = await h.press(`/settings/blocklist/${String(entry?.id)}/remove`);

    expect(result.message).toContain("still blocked by another entry");
  });

  test("answers 404 for an unknown entry", async () => {
    const h = boot();

    const result = await h.press("/settings/blocklist/999/remove");

    expect(result.status).toBe(404);
  });
});
