import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModuleContext } from "../../src/core/modules";
import { subtitlesRoutes } from "../../src/modules/subtitles/routes";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import type { SubtitleService } from "../../src/modules/subtitles/service";
import { SETTING_KEYS } from "../../src/modules/subtitles/settings";
import {
  createFakeProvider,
  createSubtitleLibrary,
  RELEASE,
  sidecar,
  subtitleBody,
  videoOf,
} from "../fixtures/subtitles";
import type { FakeProvider, SubtitleLibrary } from "../fixtures/subtitles";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface App extends SubtitleLibrary {
  readonly account: FakeProvider;
  readonly service: SubtitleService;
  readonly page: (url: string) => Promise<string>;
}

/** The download is removed as soon as the import has been announced. */
function boot(): App {
  let service: SubtitleService | null = null;
  const library = createSubtitleLibrary((event, payload) => {
    if (event === "import.finished" && "sourcePath" in payload) {
      service?.importFinished(payload);
      rmSync(payload.sourcePath, { recursive: true });
    }
  });
  cleanups.push(library.close);
  library.wishLanguages("en");
  const account = createFakeProvider();
  service = createSubtitleService({
    db: library.db,
    settings: library.settings,
    logger: library.logger,
    provider: account,
  });
  cleanups.push(service.stop);
  const routes = subtitlesRoutes(
    { db: library.db, settings: library.settings } as unknown as ModuleContext,
    service,
  );
  async function page(url: string): Promise<string> {
    const response = await routes.handle(new Request(`http://localhost${url}`));
    return response.text();
  }
  return { ...library, account, service, page };
}

const VIDEO = `${RELEASE}.mkv`;

async function importMovie(app: App, files: Readonly<Record<string, string>>): Promise<string> {
  const itemId = app.addMovie("Arrival");
  await app.importFolder(itemId, RELEASE, { [VIDEO]: "video", ...files });
  await app.service.idle();
  return videoOf(app.db, itemId).path;
}

/** A series with two episodes, both in the first season. */
function addSeries(app: App): { itemId: number; episodeIds: number[] } {
  const root = app.library.addRootFolder("tv", path.join(app.directory, "tv"));
  const itemId = app.library.upsertItem({
    module: "tv",
    type: "series",
    title: "The Show",
    sortTitle: "The Show",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "7",
    monitor: true,
    rootFolderId: root.id,
    folderPath: "",
  }).id;
  app.library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: "2020-01-01",
    status: "",
    seasons: [
      {
        seasonNumber: 1,
        title: "Season 1",
        overview: "",
        posterPath: "",
        monitored: true,
        episodes: [1, 2].map((episodeNumber) => ({
          episodeNumber,
          title: `Episode ${String(episodeNumber)}`,
          airDate: "2020-01-01",
          overview: "",
          stillPath: "",
          monitored: true,
          absoluteNumber: null,
        })),
      },
    ],
  });
  const episodeIds = app.db
    .query<{ id: number }, []>("SELECT id FROM episodes ORDER BY id")
    .all()
    .map((row) => row.id);
  return { itemId, episodeIds };
}

/** The text of the English subtitle beside each video, by video path. */
function subtitles(app: App): (string | null)[] {
  return app.db
    .query<{ path: string }, []>("SELECT path FROM media_files ORDER BY path")
    .all()
    .map((row) => {
      const file = sidecar(row.path, "en");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    });
}

describe("files in the download", () => {
  test("a movie takes the largest of a language and asks no site", async () => {
    const app = boot();

    const video = await importMovie(app, {
      "Subs/2_English.srt": subtitleBody("Short"),
      "Subs/3_English.srt": subtitleBody("The longer one"),
    });

    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("The longer one"));
    expect(app.account.searches).toEqual([]);
    expect(app.account.downloads).toEqual([]);
    expect(await app.page("/subtitles/history")).toContain("Files in the download");
  });

  test("a language the download lacks is still searched", async () => {
    const app = boot();
    app.wishLanguages("de", "en");

    const video = await importMovie(app, { "English.srt": subtitleBody("Own") });

    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("Own"));
    expect(app.account.searches.map((search) => search.languages)).toEqual([["de"]]);
  });

  test("an episode", async () => {
    const app = boot();
    const { itemId } = addSeries(app);

    await app.importFolder(itemId, "The.Show.S01E01.1080p.WEB-DL.x264-GRP", {
      "The.Show.S01E01.1080p.WEB-DL.x264-GRP.mkv": "one",
      "English.srt": subtitleBody("One"),
    });
    await app.service.idle();

    expect(subtitles(app)).toEqual([subtitleBody("One")]);
  });

  test("a season pack", async () => {
    const app = boot();
    const { itemId } = addSeries(app);
    const first = "The.Show.S01E01.1080p.WEB-DL.x264-GRP";
    const second = "The.Show.S01E02.1080p.WEB-DL.x264-GRP";

    await app.importFolder(itemId, "The.Show.S01.1080p.WEB-DL.x264-GRP", {
      [`${first}.mkv`]: "one",
      [`${second}.mkv`]: "two",
      [`Subs/${first}/2_English.srt`]: subtitleBody("One"),
      [`Subs/${second}/2_English.srt`]: subtitleBody("Two"),
    });
    await app.service.idle();

    expect(subtitles(app)).toEqual([subtitleBody("One"), subtitleBody("Two")]);
  });

  test("a single imported file takes nothing from the folder beside it", async () => {
    const app = boot();
    app.account.results = [];
    const itemId = app.addMovie("Arrival");
    const client = app.db.query<{ id: number }, []>("SELECT id FROM download_clients").get();
    const shared = path.join(app.directory, "shared");
    mkdirSync(shared);
    writeFileSync(path.join(shared, VIDEO), "video");
    writeFileSync(path.join(shared, "English.srt"), subtitleBody("Beside"));
    const download = app.downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client?.id ?? 0,
      releaseTitle: RELEASE,
      clientId: "single",
      category: "",
      status: "completed",
      size: 0,
    });

    await app.importPipeline.importDownload(download.id, { sourcePath: path.join(shared, VIDEO) });
    await app.service.idle();

    const video = videoOf(app.db, itemId).path;
    expect(existsSync(sidecar(video, "en"))).toBe(false);
    expect(app.account.searches).toHaveLength(1);
  });

  test("a file that is no subtitle is blocked and not tried from the same content", async () => {
    const app = boot();
    app.account.results = [];
    const files = { "English.srt": "not a subtitle" };

    const video = await importMovie(app, files);
    const again = app.addMovie("Arrival");
    await app.importFolder(again, RELEASE, { [VIDEO]: "again", ...files });
    await app.service.idle();

    expect(existsSync(sidecar(video, "en"))).toBe(false);
    const history = app.service.repository.listHistory({ limit: 10, offset: 0 });
    expect(history.rows).toHaveLength(1);
  });

  test("switched off, or without languages, nothing is taken", async () => {
    const app = boot();
    app.account.results = [];
    app.settings.set(SETTING_KEYS.release, "false");

    const video = await importMovie(app, { "English.srt": subtitleBody("Own") });

    expect(existsSync(sidecar(video, "en"))).toBe(false);
    expect(app.account.searches).toHaveLength(1);
    expect(await app.page("/subtitles/settings")).toContain("come from the release itself");
  });

  test("the overview lists the source, which a run cannot search", async () => {
    const app = boot();
    app.account.status = { status: "notConfigured", remaining: null };

    const overview = await app.page("/subtitles");

    expect(overview).toContain("Files in the download");
    expect(overview).not.toContain("Search now");
  });
});
