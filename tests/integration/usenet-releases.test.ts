/* eslint-disable import/max-dependencies -- the pages run over the real services */
import { afterEach, describe, expect, test } from "bun:test";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createReleasesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import { createApp } from "../../src/core/app";
import { PROWLARR } from "../../src/core/indexers/prowlarr";
import { syncIndexers } from "../../src/core/indexers/source-sync";
import { itemPages } from "../../src/ui/item-pages";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];
const servers: { readonly stop: (force: boolean) => unknown }[] = [];
const fakes: FakeClient[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  await Promise.all(
    fakes.splice(0).map(async (fake) => {
      await fake.stop();
    }),
  );
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const HASH = "a".repeat(40);
const TITLE = "Heat.1995.1080p.BluRay.x264";
const DAY_MS = 86_400_000;

/** One address with a torrent under /torrent and a usenet post under /usenet. */
function startIndexer(): string {
  const posted = new Date(Date.now() - 12.5 * DAY_MS).toUTCString();
  const items: Readonly<Record<string, string>> = {
    "/torrent": `<item><title>${TITLE}-TOR</title><guid>t1</guid><size>9000000000</size><link>magnet:?xt=urn:btih:${HASH}</link><attr name="seeders" value="37"/></item>`,
    "/usenet": `<item><title>${TITLE}-NZB</title><guid>u1</guid><size>9000000000</size><pubDate>${posted}</pubDate><enclosure url="http://nzb.test/1.nzb" length="1"/></item>`,
  };
  const server = Bun.serve({
    port: 0,
    fetch: (request) => new Response(`<rss><channel>${items[new URL(request.url).pathname] ?? ""}</channel></rss>`),
  });
  servers.push(server);
  return `http://localhost:${String(server.port)}`;
}

async function prowlarrList(): Promise<Response> {
  return Response.json([{ id: 4, name: "NZB site", enable: true, protocol: "usenet" }]);
}

interface Harness {
  readonly indexers: ReturnType<typeof createIndexerRegistry>;
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly logger: ReturnType<typeof createLogger>;
  readonly downloads: ReturnType<typeof createDownloadRepository>;
  readonly service: ReturnType<typeof createDownloadService>;
  readonly fake: FakeClient;
  readonly itemId: number;
  readonly addClient: (type: "qbittorrent" | "sabnzbd", enabled?: boolean) => number;
  readonly page: (path: string) => Promise<string>;
  readonly post: (path: string, fields: Readonly<Record<string, string>>) => Promise<number>;
}

function boot(): Harness {
  const database = createTestDatabase("cevarr-usenet-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const fake = startFakeClient();
  fakes.push(fake);
  const url = startIndexer();
  // The same name twice, as one site can have both.
  for (const protocol of ["torrent", "usenet"] as const) {
    indexers.add({
      name: "Site",
      url: `${url}/${protocol}`,
      apiKey: null,
      enabled: true,
      priority: 0,
      mediaScope: "both",
      rateLimitMs: 0,
      protocol,
    });
  }
  const service = createDownloadService({
    db,
    downloads,
    library,
    releases,
    indexers,
    settings,
    logger,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
  });
  const { id: itemId } = library.upsertItem({
    module: "movies",
    type: "movie",
    title: "Heat",
    sortTitle: "Heat",
    year: 1995,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "949",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });
  const movies = itemPages(
    {
      db,
      logger,
      settings,
      library,
      releases,
      downloads,
      indexers,
      grabDecision: testGrabDecision(db, indexers),
      downloadsService: service,
    },
    "movies",
  );
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(withShellRoutes(app, { db, logger, settings, downloadsService: service, metadata: {} as never }));

  return {
    indexers,
    settings,
    logger,
    downloads,
    service,
    fake,
    itemId,
    addClient: (type, enabled = true) =>
      downloads.createDownloadClient({
        name: type,
        type,
        baseUrl: fake.url,
        username: "admin",
        password: "secret",
        categoryMap: [],
        pathMapping: [],
        enabled,
      }).id,
    async page(path): Promise<string> {
      const request = new Request(`http://localhost${path}`);
      const response = await (path.startsWith("/settings") ? app.handle(request) : movies.handle(request));
      return response.text();
    },
    async post(path, fields): Promise<number> {
      const response = await app.handle(
        new Request(`http://localhost${path}`, { method: "POST", body: new URLSearchParams(fields) }),
      );
      return response.status;
    },
  };
}

describe("usenet releases", () => {
  test("are offered only with a client that takes them", () => {
    const { indexers, addClient } = boot();
    const searched = (): readonly string[] => indexers.enabled().map(({ protocol }) => protocol);
    expect(searched()).toEqual(["torrent"]);
    addClient("sabnzbd", false);
    expect(searched()).toEqual(["torrent"]);
    addClient("sabnzbd");
    expect(searched()).toEqual(["usenet"]);
    addClient("qbittorrent");
    expect(searched().toSorted()).toEqual(["torrent", "usenet"]);
  });

  test("show their age where a torrent shows its seeders", async () => {
    const { itemId, addClient, page, settings } = boot();
    addClient("qbittorrent");
    addClient("sabnzbd");
    const path = `/movies/${String(itemId)}/search?query=heat`;
    const html = await page(path);
    expect(html).toMatch(/12 days ago\s*<span class="table__sub">Usenet<\/span>/u);
    expect(html).toContain('data-sort-value="37"');
    expect(html.indexOf(`${TITLE}-NZB`)).toBeLessThan(html.indexOf(`${TITLE}-TOR`));
    expect(html.match(/name="seeders"/gu)).toHaveLength(1);

    settings.set("downloads.preferredProtocol", "torrent");
    const turned = await page(path);
    expect(turned.indexOf(`${TITLE}-TOR`)).toBeLessThan(turned.indexOf(`${TITLE}-NZB`));
  });

  test("never go to a client for torrents, and torrents not to one for usenet", async () => {
    const { itemId, addClient, downloads, indexers, service, settings, fake } = boot();
    const torrents = addClient("qbittorrent");
    const idOf = (wanted: string): number | null =>
      indexers.list().find(({ protocol }) => protocol === wanted)?.id ?? null;
    const post = { itemId, releaseTitle: `${TITLE}-NZB`, link: "http://nzb.test/1.nzb", indexerId: idOf("usenet") };
    await expect(service.grab(post)).rejects.toThrow("No enabled download client takes usenet releases.");
    expect(fake.added).toEqual([]);

    settings.set("downloads.defaultClient", String(addClient("sabnzbd")));
    await service.grab({
      itemId,
      releaseTitle: `${TITLE}-TOR`,
      link: `magnet:?xt=urn:btih:${HASH}`,
      indexerId: idOf("torrent"),
    });
    expect(downloads.listDownloadsByItem(itemId).map(({ downloadClientId }) => downloadClientId)).toEqual([torrents]);
  });

  test("come from the usenet indexers of Prowlarr", async () => {
    const { addClient, indexers, settings, logger } = boot();
    addClient("sabnzbd");
    settings.set("indexers.prowlarrUrl", "http://prowlarr:9696");
    settings.set("indexers.prowlarrApiKey", "key");
    expect(await syncIndexers(PROWLARR, { indexers, settings, logger, fetch: prowlarrList })).toEqual({
      ok: true,
      added: 1,
      updated: 0,
      skipped: 0,
    });
    expect(indexers.enabled().map(({ name }) => name)).toContain("NZB site");
  });
});

describe("the usenet settings", () => {
  const CLIENTS = "/settings?section=download-clients";
  const INDEXERS = "/settings?section=indexers";

  test("stay away without a usenet client", async () => {
    const { addClient, page, post, settings } = boot();
    addClient("qbittorrent");
    settings.set("downloads.preferredProtocol", "torrent");
    expect(await page(CLIENTS)).not.toContain("preferredProtocol");
    const indexerPage = await page(INDEXERS);
    expect(indexerPage).not.toContain('name="protocol"');
    expect(indexerPage).toContain("usenet, not searched");
    // A form without the choice leaves it as it is.
    await post("/settings/download-clients/auto-import", { autoImport: "on" });
    expect(settings.get("downloads.preferredProtocol")).toBe("torrent");
  });

  test("offer the preference and the type of an indexer with one", async () => {
    const { addClient, indexers, page, post, settings } = boot();
    addClient("qbittorrent");
    addClient("sabnzbd");
    expect(await page(CLIENTS)).toContain('name="preferredProtocol"');
    await post("/settings/download-clients/auto-import", { autoImport: "on", preferredProtocol: "torrent" });
    expect(settings.get("downloads.preferredProtocol")).toBe("torrent");

    expect(await page(INDEXERS)).toContain('name="protocol"');
    await post("/settings/indexers", { name: "Mine", url: "http://nzb.test/api", protocol: "usenet" });
    const mine = indexers.list().find(({ name }) => name === "Mine");
    expect(mine?.protocol).toBe("usenet");
    const edit = `/settings/indexers/${String(mine?.id)}/edit`;
    expect(await page(edit)).toMatch(/value="usenet" selected/u);
    // Another address is another indexer, but the form says what it is.
    await post(edit, { name: "Mine", url: "http://other.test/api", protocol: "usenet", enabled: "on" });
    expect(indexers.findById(mine?.id ?? 0)).toMatchObject({ url: "http://other.test/api", protocol: "usenet" });
  });
});
