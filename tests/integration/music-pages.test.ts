/* eslint-disable import/max-dependencies -- the test wires the services under test */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unusedEntryKey } from "../../src/core/downloads/unused-kept";
import { startFakeClient } from "../fixtures/download-client";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createLogger,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import { createAlbumImporter } from "../../src/core/import/audio/album";
import { createMusicRepository } from "../../src/core/music/repository";
import { createIndexerRegistry } from "../../src/core/indexers/registry";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import type { MusicDeps } from "../../src/core/modules";
import type { ReleaseGroup } from "../../src/core/metadata/musicbrainz";
import { ALL_MODULES } from "../../src/modules";
import { musicRoutes } from "../../src/modules/music/routes";
import { createMusicService } from "../../src/modules/music/service";
import type { MusicService } from "../../src/modules/music/service";
import { formatDateTime } from "../../src/ui/html";
import { withShellRoutes } from "../../src/ui/routes";
import { breadcrumbs } from "../fixtures/breadcrumbs";
import { flac, mp3 } from "../fixtures/audio";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";
import { ARTIST_ID, edition, fakeMusicBrainz, releaseGroup, track } from "../fixtures/music";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const standard = edition("standard", [track(1, "World in My Eyes"), track(2, "Halo")]);
const deluxe = edition("deluxe", [...standard.tracks, track(3, "Dangerous")], {
  date: "2016",
  disambiguation: "deluxe",
});

interface Boot {
  readonly get: (path: string) => Promise<Response>;
  readonly post: (path: string, fields?: readonly (readonly [string, string])[]) => Promise<Response>;
  readonly service: MusicService;
  readonly deps: MusicDeps;
  readonly groups: ReleaseGroup[];
}

function boot(): Boot {
  const database = createTestDatabase("cevarr-music-pages-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "library.recycleDays", default: "0" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
    { key: "indexers.maxConcurrentSearches", default: "3" },
    { key: "indexers.searchTimeoutMs", default: "15000" },
    { key: "indexers.disableAfterFailures", default: "3" },
    { key: "indexers.resultCacheMs", default: "60000" },
  ]);
  const library = createLibraryRepository(db);
  const musicFolder = path.join(database.directory, "music");
  mkdirSync(musicFolder);
  library.addRootFolder("music", musicFolder);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const groups = [
    releaseGroup("ultra", "Ultra", { firstReleaseDate: "1997-04-14" }),
    releaseGroup("violator", "Violator <1990>"),
    releaseGroup("live", "101", { secondaryTypes: ["Live"], firstReleaseDate: "1989" }),
  ];
  const musicbrainz = fakeMusicBrainz({ groups: () => groups, editions: [standard, deluxe] });
  const importPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    albums: createAlbumImporter({ library, music: createMusicRepository(db), musicbrainz }),
  });
  const deps: MusicDeps = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    downloadsService: createDownloadService({
      db,
      downloads,
      library,
      releases,
      settings,
      logger,
      importPipeline,
    }),
    indexers: createIndexerRegistry(db, logger, settings),
    importPipeline,
    seenReleases: createSeenReleases(db),
    grabDecision: testGrabDecision(db),
    musicbrainz,
  };
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService: deps.downloadsService,
      metadata: createTmdbClient({ db, settings, logger }),
      nav: [],
      modules: ALL_MODULES,
    }),
  );
  app.use(musicRoutes(deps));
  return {
    deps,
    groups,
    service: createMusicService(deps),
    get: async (address): Promise<Response> => {
      const response = await app.handle(new Request(`http://localhost${address}`));
      return response;
    },
    post: async (address, fields = []): Promise<Response> => {
      const body = new URLSearchParams();
      for (const [name, value] of fields) {
        body.append(name, value);
      }
      const response = await app.handle(new Request(`http://localhost${address}`, { method: "POST", body }));
      return response;
    },
  };
}

async function text(response: Promise<Response>): Promise<string> {
  const answer = await response;
  return answer.text();
}

/** The routes read albums in the background; this waits until all have a track list. */
async function albumsRead({ service }: Boot): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (service.music.listAlbums().every((album) => album.editionId !== null)) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- polls work that runs elsewhere
    await Bun.sleep(5);
  }
  throw new Error("The albums were not read");
}

function undoPath(response: Response): string {
  const cookie = decodeURIComponent(response.headers.get("set-cookie") ?? "");
  return /\/undo\/[0-9a-f-]+/u.exec(cookie)?.[0] ?? "";
}

async function addWith(app: Boot, albums: string): Promise<number> {
  const response = await app.post(`/music/add/${ARTIST_ID}`, [
    ["albums", albums],
    ["follow", "new"],
    ["rootFolderId", "1"],
    ["qualityProfileId", "999"],
  ]);
  expect(response.headers.get("location")).toBe("/music/artists/1");
  await albumsRead(app);
  return 1;
}

describe("music pages", () => {
  test("an artist is searched, configured and added", async () => {
    const app = boot();
    expect(await text(app.get("/music/artists"))).toContain("No artists yet");
    expect(await text(app.get("/music/add?query=depeche"))).toContain(`/music/add/${ARTIST_ID}`);
    expect(await text(app.get(`/music/add/${ARTIST_ID}`))).toContain("All studio albums");
    await addWith(app, "latest");
    const artist = app.service.music.findArtist(1);
    // A profile that was never on offer is not stored.
    expect(artist).toMatchObject({ follow: "new", rootFolderId: 1, qualityProfileId: null });
    expect(app.service.music.listAlbums()).toHaveLength(1);
    expect(await text(app.get("/music"))).toContain("Ultra");
    expect(await text(app.get("/music/add?query=depeche"))).toContain("In library");
  });

  test("artist and album pages name their title once and give dates in words", async () => {
    const app = boot();
    await addWith(app, "latest");
    const [album] = app.service.music.listAlbums();

    const artist = await text(app.get("/music/artists/1"));
    const page = await text(app.get(`/music/${String(album?.itemId)}`));

    expect(artist).toContain('<h1 class="page-head__title">Depeche Mode</h1>');
    expect(artist).not.toMatch(/<h2[^>]*>\s*Depeche Mode/u);
    expect(artist).toContain('<time datetime="1997-04-14">14 Apr 1997</time>');
    expect(page).toContain('<h1 class="page-head__title">Ultra (1997)</h1>');
    expect(page).not.toMatch(/<h2[^>]*>\s*Ultra/u);
    expect(page).toContain('<time datetime="1997-04-14">14 Apr 1997</time>');
    expect(artist + page).not.toContain("/ FRAME");
    for (const html of [artist, page]) {
      expect(html).toMatch(/aria-label="Breadcrumb">\s*<a class="back-link" href="\/music">\s*Music\s*<\/a>/u);
      expect(html).not.toMatch(/MUSIC \/ (?:ID|ARTIST)/u);
    }
  });

  test("an album page gives history times in the configured time zone", async () => {
    const app = boot();
    await addWith(app, "latest");
    const [album] = app.service.music.listAlbums();
    const itemId = album?.itemId ?? 0;
    const downloads = createDownloadRepository(app.deps.db);
    downloads.createHistory({ itemId, episodeId: null, eventType: "grab", data: {} });
    const [event] = downloads.listHistory({ itemId });
    app.deps.settings.set("general.timezone", "Pacific/Kiritimati");

    const page = await text(app.get(`/music/${String(itemId)}`));

    expect(page).toContain(formatDateTime(event?.createdAt, "Pacific/Kiritimati"));
  });

  test("all studio albums leave live records out", async () => {
    const app = boot();
    await addWith(app, "albums");
    const inLibrary = app.service.music.listCatalogue(1).filter((entry) => entry.itemId !== null);
    expect(inLibrary.map((entry) => entry.providerId)).toEqual(["ultra", "violator"]);
  });

  test("selected albums become wanted, with escaped titles and tracks", async () => {
    const app = boot();
    await addWith(app, "none");
    const page = await text(app.get("/music/artists/1"));
    expect(page).toContain("Violator &lt;1990&gt;");
    expect(page).toContain('<label class="table__check">');
    // Inside a quoted attribute the angle brackets are harmless.
    expect(page.replaceAll(/[=]"[^"]*"/gu, "")).not.toContain("Violator <1990>");

    await app.post("/music/artists/1/want", [
      ["albums", "violator"],
      ["albums", "live"],
      ["albums", "unknown"],
    ]);
    await albumsRead(app);
    const [album] = app.service.music.listAlbums();
    expect(app.service.music.listAlbums()).toHaveLength(2);
    const html = await text(app.get(`/music/${String(album?.itemId)}`));
    expect(html).toContain("World in My Eyes");
    expect(html).toContain("No file");
  });

  test("a followed artist gets new albums, not old ones that were missing", async () => {
    const app = boot();
    await addWith(app, "none");
    const today = new Date().toISOString().slice(0, 10);
    app.groups.push(
      releaseGroup("new", "Memento", { firstReleaseDate: today }),
      releaseGroup("old", "Forgotten", { firstReleaseDate: "1985" }),
    );
    await app.post("/music/artists/1/refresh");
    await albumsRead(app);
    const wanted = app.service.music.listCatalogue(1).filter((entry) => entry.itemId !== null);
    expect(wanted.map((entry) => entry.providerId)).toEqual(["new"]);
  });

  test("an edition can be chosen and given back", async () => {
    const app = boot();
    await addWith(app, "latest");
    const [album] = app.service.music.listAlbums();
    const base = `/music/${String(album?.itemId)}`;
    expect(await text(app.get(`${base}/editions`))).toContain("deluxe");
    await app.post(`${base}/editions`, [["editionId", "deluxe"]]);
    expect(await text(app.get(base))).toContain("Dangerous");
    await app.post(`${base}/editions`, [["editionId", ""]]);
    expect(await text(app.get(base))).not.toContain("Dangerous");
  });

  test("a deleted album comes back with its tracks, folder and edition", async () => {
    const app = boot();
    await addWith(app, "latest");
    const { music } = app.service;
    const [before] = music.listAlbums();
    const itemId = before?.itemId ?? 0;
    const profile = app.deps.releases.listQualityProfilesByMediaType("music")[0]?.id ?? 0;
    app.deps.releases.setItemQualityProfile(itemId, profile);
    await app.post(`/music/${String(itemId)}/editions`, [["editionId", "deluxe"]]);

    const deleted = await app.post(`/music/${String(itemId)}/delete`);
    expect(music.listAlbums()).toEqual([]);
    const restored = await app.post(undoPath(deleted));
    expect(restored.status).toBe(303);
    const [after] = music.listAlbums();
    expect(after).toMatchObject({ editionId: "deluxe", editionPinned: true });
    expect(music.listTracks(after?.itemId ?? 0)).toHaveLength(3);
    expect(app.deps.releases.findItemQualityProfile(after?.itemId ?? 0)?.id).toBe(profile);
  });

  test("an album does not come back without its artist", async () => {
    const app = boot();
    await addWith(app, "latest");
    const refused = await app.post("/music/artists/1/delete");
    expect(refused.headers.get("location")).toBe("/music/artists/1");
    const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
    const deleted = await app.post(`/music/${String(itemId)}/delete`);
    await app.post("/music/artists/1/delete");
    expect(app.service.music.listArtists()).toEqual([]);
    const undone = await app.post(undoPath(deleted));
    expect(undone.status).toBe(410);
  });

  test("monitoring, editing, searching and covers answer", async () => {
    const app = boot();
    await addWith(app, "latest");
    const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
    const base = `/music/${String(itemId)}`;
    await app.post(`${base}/monitor`, [
      ["monitor", "false"],
      ["ids", String(itemId)],
    ]);
    expect(app.deps.library.findItemById(itemId)?.monitor).toBe(false);
    await app.post(`${base}/edit`, [["monitor", "true"]]);
    expect(app.deps.library.findItemById(itemId)).toMatchObject({
      monitor: true,
      rootFolderId: null,
    });
    const pages = ["", "/edit", "/delete", "/search", "/search?query=ultra"];
    const answers = await Promise.all(pages.map(async (page) => app.get(`${base}${page}`)));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
    const cover = await app.get(`${base}/cover`);
    expect(cover.headers.get("content-type")).toBe("image/svg+xml");
    const found = await app.get("/music/covers/not-an-album");
    expect(found.headers.get("content-type")).toBe("image/svg+xml");
    const search = await app.post(`${base}/auto-search`);
    expect(search.headers.get("location")).toBe(base);
  });

  test("an album shows its download and the list can search it", async () => {
    const app = boot();
    await addWith(app, "latest");
    await app.service.settled();
    const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
    const client = app.deps.downloads.createDownloadClient({
      name: "client",
      baseUrl: "http://127.0.0.1:1",
      username: "u",
      password: "p",
      type: "qbittorrent",
      categoryMap: [],
      pathMapping: [],
      enabled: false,
    });
    app.deps.downloads.createDownload({
      itemId,
      downloadClientId: client.id,
      releaseTitle: "Album <i>",
      clientId: "a",
      category: "",
      episodeId: null,
      indexerId: null,
      status: "downloading",
      size: 1,
    });

    const albumAddress = `/music/${String(itemId)}`;
    const albumHtml = await text(app.get(albumAddress));
    expect(albumHtml).toContain("Album &lt;i&gt;");
    const listHtml = await text(app.get("/music"));
    expect(listHtml).toContain('formaction="/music/search-selected"');
    const search = await app.post("/music/search-selected", [["ids", String(itemId)]]);
    expect(search.headers.get("location")).toBe(`/music?selected=${String(itemId)}`);
  });

  test("the album page keeps what Search and grab came to", async () => {
    const app = boot();
    app.deps.db
      .query(
        "INSERT INTO indexers (name, url, priority, media_scope, enabled, rate_limit_ms, created_at, updated_at) VALUES ('Fake', 'http://127.0.0.1:1', 0, 'both', 1, 0, '2020-01-05', '2020-01-05')",
      )
      .run();
    app.deps.downloads.createDownloadClient({
      name: "client",
      baseUrl: "http://127.0.0.1:1",
      username: "u",
      password: "p",
      type: "qbittorrent",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    await addWith(app, "latest");
    await app.service.settled();
    const base = `/music/${String(app.service.music.listAlbums()[0]?.itemId ?? 0)}`;
    // The search that follows adding an album is not kept.
    expect(await text(app.get(base))).toContain("No search recorded yet.");
    await app.post(`${base}/auto-search`);
    expect(await text(app.get(base))).toMatch(/Last search [^<]+: no releases found\./u);
  });

  test("a finished download is given to its tracks by hand", async () => {
    const app = boot();
    await addWith(app, "latest");
    const { deps } = app;
    const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
    const base = `/music/${String(itemId)}`;
    expect(await text(app.get(`${base}/import`))).toContain("Nothing to import");

    const root = deps.library.findRootFolders("music")[0]?.path ?? "";
    const folder = path.join(root, "download");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "a <b>.flac"), flac({ seconds: 60 }));
    const client = deps.downloads.createDownloadClient({
      name: "client",
      type: "qbittorrent",
      baseUrl: "http://localhost",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const download = deps.downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "Depeche Mode - Ultra",
      clientId: "hash",
      category: "music",
      status: "completed",
      size: 1,
      savePath: folder,
    });
    expect(await text(app.get(base))).toContain("Import by hand");
    const page = await text(app.get(`${base}/import?edition=deluxe`));
    expect(page).toContain("Track 2 is missing.");
    expect(page).toContain("a &lt;b&gt;.flac");

    const imported = await app.post(`${base}/import`, [
      ["download", String(download.id)],
      ["edition", "deluxe"],
      ["file", "a <b>.flac"],
      ["track", "1-3"],
    ]);
    expect(imported.headers.get("location")).toBe(base);
    const tracks = app.service.music.listTracks(itemId);
    expect(tracks.map((row) => row.mediaFileId !== null)).toEqual([false, false, true]);

    await app.post(`${base}/delete`, [["deleteFiles", "on"]]);
    expect(readdirSync(root)).toEqual(["download"]);
  });

  test("a worse album is imported by hand only when the box is ticked", async () => {
    const app = boot();
    await addWith(app, "latest");
    const { deps } = app;
    const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
    const base = `/music/${String(itemId)}`;
    const root = deps.library.findRootFolders("music")[0]?.path ?? "";
    const client = deps.downloads.createDownloadClient({
      name: "client",
      type: "qbittorrent",
      baseUrl: "http://localhost",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    const finished = (name: string, data: Uint8Array, extension: string): [string, string][] => {
      const folder = path.join(root, name);
      mkdirSync(folder);
      const files = [1, 2].map((number) => `${String(number)}.${extension}`);
      for (const file of files) {
        writeFileSync(path.join(folder, file), data);
      }
      const { id } = deps.downloads.createDownload({
        itemId,
        episodeId: null,
        indexerId: null,
        downloadClientId: client.id,
        releaseTitle: `Depeche Mode - ${name}`,
        clientId: name,
        category: "music",
        status: "completed",
        size: 1,
        savePath: folder,
      });
      const fields: [string, string][] = [
        ["download", String(id)],
        ["edition", "standard"],
        ...files.flatMap((file, index): [string, string][] => [
          ["file", file],
          ["track", `1-${String(index + 1)}`],
        ]),
      ];
      return fields;
    };
    const onDisk = (): string[] =>
      deps.db
        .query<{ quality: string }, []>("SELECT quality FROM media_files")
        .all()
        .map((row) => row.quality);
    await app.post(`${base}/import`, finished("flac", flac({ seconds: 60 }), "flac"));
    const fields = finished("mp3", mp3({ seconds: 60 }), "mp3");

    const asked = await text(app.post(`${base}/import`, fields));
    expect(asked).toContain("What is on disk is better");
    expect(asked).toContain("Replace the better file");
    expect(onDisk()).toEqual(["FLAC 16bit", "FLAC 16bit"]);

    const unticked = await app.post(`${base}/import`, [...fields, ["asked", "1"]]);
    expect(unticked.status).toBe(502);
    expect(onDisk()).toEqual(["FLAC 16bit", "FLAC 16bit"]);

    await app.post(`${base}/import`, [...fields, ["asked", "1"], ["replaceBetter", "on"]]);
    expect(onDisk()).toEqual(["MP3 128", "MP3 128"]);
  });

  test("imports an unused album download from /queue/unused and confirms replacing better files", async () => {
    const app = boot();
    const qbit = startFakeClient();
    try {
      await addWith(app, "latest");
      const { deps } = app;
      const itemId = app.service.music.listAlbums()[0]?.itemId ?? 0;
      const base = `/music/${String(itemId)}`;
      const downloadsDir = path.join(path.dirname(deps.library.findRootFolders("music")[0]?.path ?? ""), "qbit-music");
      const flacDir = path.join(downloadsDir, "music", "DepecheMode-Ultra-FLAC");
      const mp3Dir = path.join(downloadsDir, "music", "DepecheMode-Ultra-MP3");
      mkdirSync(flacDir, { recursive: true });
      mkdirSync(mp3Dir, { recursive: true });
      const oldUnix = Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000);
      const oldDate = new Date(oldUnix * 1000);
      const trackTitles = ["World in My Eyes", "Halo"] as const;
      for (const [index, title] of trackTitles.entries()) {
        const number = index + 1;
        const flacFile = path.join(flacDir, `${String(number)}.flac`);
        const mp3File = path.join(mp3Dir, `${String(number)}.mp3`);
        writeFileSync(
          flacFile,
          flac({
            seconds: 60,
            comments: [
              "ALBUM=Ultra",
              "ALBUMARTIST=Depeche Mode",
              "ARTIST=Depeche Mode",
              `TITLE=${title}`,
              `TRACKNUMBER=${String(number)}`,
            ],
          }),
        );
        writeFileSync(mp3File, mp3({ seconds: 60 }));
        utimesSync(flacFile, oldDate, oldDate);
        utimesSync(mp3File, oldDate, oldDate);
      }
      const client = deps.downloads.createDownloadClient({
        name: "qBit",
        type: "qbittorrent",
        baseUrl: qbit.url,
        username: "admin",
        password: "secret",
        categoryMap: [{ module: "music", category: "music" }],
        pathMapping: [{ remote: "/dl", local: downloadsDir }],
        enabled: true,
      });
      qbit.torrents.set("h-flac", {
        hash: "h-flac",
        name: "DepecheMode-Ultra-FLAC",
        state: "uploading",
        progress: 1,
        ratio: 1,
        completion_on: oldUnix,
        save_path: "/dl/music",
        content_path: "/dl/music/DepecheMode-Ultra-FLAC",
        category: "music",
      });
      qbit.torrents.set("h-mp3", {
        hash: "h-mp3",
        name: "DepecheMode-Ultra-MP3",
        state: "uploading",
        progress: 1,
        ratio: 1,
        completion_on: oldUnix,
        save_path: "/dl/music",
        content_path: "/dl/music/DepecheMode-Ultra-MP3",
        category: "music",
      });

      const flacKey = unusedEntryKey({ kind: "client", clientId: client.id, externalId: "h-flac", path: flacDir });
      const mp3Key = unusedEntryKey({ kind: "client", clientId: client.id, externalId: "h-mp3", path: mp3Dir });

      const formHtml = await text(app.get(`${base}/import?unused=${encodeURIComponent(flacKey)}&edition=standard`));
      expect(formHtml).toContain("DepecheMode-Ultra-FLAC");
      expect(formHtml).toContain(`name="unused" type="hidden" value="${flacKey}"`);

      const imported = await app.post(`${base}/import`, [
        ["unused", flacKey],
        ["edition", "standard"],
        ["file", "1.flac"],
        ["track", "1-1"],
        ["file", "2.flac"],
        ["track", "1-2"],
      ]);
      expect(imported.status).toBe(303);
      expect(imported.headers.get("location")).toBe(base);
      const afterFlac = await text(app.get("/queue/unused"));
      expect(afterFlac).not.toContain("DepecheMode-Ultra-FLAC");
      expect(afterFlac).toContain("DepecheMode-Ultra-MP3");

      // Worse unused MP3 triggers the better-files confirmation loop carrying `unused`.
      const mp3Fields: [string, string][] = [
        ["unused", mp3Key],
        ["edition", "standard"],
        ["file", "1.mp3"],
        ["track", "1-1"],
        ["file", "2.mp3"],
        ["track", "1-2"],
      ];
      const askedHtml = await text(app.post(`${base}/import`, mp3Fields));
      expect(askedHtml).toContain("What is on disk is better");
      expect(askedHtml).toContain(`name="unused" value="${mp3Key}"`);

      const replaced = await app.post(`${base}/import`, [...mp3Fields, ["asked", "1"], ["replaceBetter", "on"]]);
      expect(replaced.status).toBe(303);
      const qualities = deps.db
        .query<{ quality: string }, []>("SELECT quality FROM media_files ORDER BY id")
        .all()
        .map((row) => row.quality);
      expect(qualities).toEqual(["MP3 128", "MP3 128"]);
    } finally {
      await qbit.stop();
    }
  });

  test("what is not in the library is a 404", async () => {
    const app = boot();
    const answers = await Promise.all(
      ["/music/7", "/music/abc", "/music/artists/7", "/music/7/edit"].map(async (address) => app.get(address)),
    );
    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404]);
  });
});

describe("the trail above the pages below an album", () => {
  test("leads from music to the album on editions and import", async () => {
    const app = boot();
    await addWith(app, "latest");
    const base = `/music/${String(app.service.music.listAlbums()[0]?.itemId ?? 0)}`;

    const editions = await text(app.get(`${base}/editions`));
    const importing = await text(app.get(`${base}/import`));

    for (const html of [editions, importing]) {
      expect(breadcrumbs(html).map(([href]) => href)).toEqual(["/music", base]);
      expect(breadcrumbs(html)[0]?.[1]).toBe("Music");
    }
    expect(editions).not.toContain("Back to album");
  });

  test("leads back to music while an artist is added", async () => {
    const app = boot();

    const results = await text(app.get("/music/add?query=depeche"));

    expect(breadcrumbs(results)).toEqual([["/music", "Music"]]);
  });
});
