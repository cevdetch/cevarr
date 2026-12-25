/* eslint-disable import/max-dependencies -- integration test drives the service and its pages */
import { afterEach, describe, expect, test } from "bun:test";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import type { ModuleContext } from "../../src/core/modules";
import { SubtitleProviderError } from "../../src/modules/subtitles/provider";
import type {
  ProviderState,
  SubtitleProvider,
  SubtitleSearchRequest,
} from "../../src/modules/subtitles/provider";
import { subtitlesRoutes } from "../../src/modules/subtitles/routes";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import type { SubtitleService } from "../../src/modules/subtitles/service";
import { SETTING_KEYS } from "../../src/modules/subtitles/settings";
import type { SubtitleCandidate } from "../../src/modules/subtitles/types";
import {
  candidate,
  createFakeProvider,
  createSubtitleLibrary,
  subtitleBody,
  videoOf,
} from "../fixtures/subtitles";
import type { FakeProvider, SubtitleLibrary } from "../fixtures/subtitles";
import { collectingSink, parseLogLine } from "../fixtures/logs";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

interface SecondSource extends SubtitleProvider {
  readonly searches: SubtitleSearchRequest[];
  readonly downloads: string[];
  results: SubtitleCandidate[];
  status: ProviderState;
  on: boolean;
  onSearch: () => void;
  onDownload: () => string;
}

function other(fileId: string): SubtitleCandidate {
  return candidate({ provider: "gestdown", fileId });
}

function secondSource(): SecondSource {
  const source: SecondSource = {
    id: "gestdown",
    name: "Gestdown",
    searches: [],
    downloads: [],
    results: [other("g1")],
    status: { status: "ready", remaining: null },
    on: true,
    onSearch: () => {
      // Answers.
    },
    onDownload: () => subtitleBody("Second source"),
    enabled: () => source.on,
    state: () => source.status,
    // eslint-disable-next-line eslint/require-await -- the source is asynchronous
    async search(request) {
      source.searches.push(request);
      source.onSearch();
      return source.results;
    },
    // eslint-disable-next-line eslint/require-await -- the source is asynchronous
    async download(fileId, sending) {
      sending?.();
      source.downloads.push(fileId);
      const bytes = new TextEncoder().encode(source.onDownload());
      return { bytes, remaining: null, resetAt: null };
    },
  };
  return source;
}

interface App extends SubtitleLibrary {
  readonly account: FakeProvider;
  readonly second: SecondSource;
  readonly service: SubtitleService;
  readonly videoId: number;
  readonly page: (url: string, form?: Record<string, string>) => Promise<string>;
  readonly missed: () => number;
}

async function boot(metadata?: MetadataProvider, logger?: Logger): Promise<App> {
  const library = createSubtitleLibrary();
  cleanups.push(library.close);
  library.wishLanguages("en");
  const itemId = library.addMovie("Arrival");
  await library.importVideo(itemId);
  const account = createFakeProvider();
  const second = secondSource();
  const service = createSubtitleService({
    db: library.db,
    settings: library.settings,
    logger: logger ?? library.logger,
    provider: account,
    sources: [second],
    metadata,
  });
  cleanups.push(service.stop);
  const app = subtitlesRoutes(
    { db: library.db, settings: library.settings } as unknown as ModuleContext,
    service,
  );
  async function page(url: string, form?: Record<string, string>): Promise<string> {
    const response = await app.handle(
      new Request(
        `http://localhost${url}`,
        form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) },
      ),
    );
    return response.text();
  }
  const missed = (): number =>
    library.db.query("SELECT 1 FROM subtitle_searches WHERE last_searched_at IS NOT NULL").all()
      .length;
  return {
    ...library,
    account,
    second,
    service,
    videoId: videoOf(library.db, itemId).id,
    page,
    missed,
  };
}

function quota(): never {
  throw new SubtitleProviderError("quota", "No downloads left");
}

describe("several sources", () => {
  test("one that fails to search hides nothing of the other", async () => {
    const app = await boot();
    app.second.onSearch = (): never => {
      throw new SubtitleProviderError("unavailable", "Gestdown is not available");
    };
    app.account.results = [candidate()];

    const stats = await app.service.runSearch();

    expect(stats).toMatchObject({ searched: 1, downloaded: 1, stoppedBy: null });
    expect(app.account.downloads).toEqual(["1"]);
  });

  test.each(["quota", "rateLimited"] as const)(
    "a source held by %s leaves no miss",
    async (kind) => {
      const app = await boot();
      app.account.results = [];
      app.second.onSearch = (): never => {
        throw new SubtitleProviderError(kind, "Later");
      };

      await app.service.runSearch();

      expect(app.account.searches).toHaveLength(1);
      expect(app.missed()).toBe(0);
    },
  );

  test("a source paused out of quota before the search leaves no miss", async () => {
    const app = await boot();
    app.account.results = [];
    app.second.status = {
      status: "parked",
      kind: "quota",
      reason: "No",
      until: null,
      remaining: null,
    };

    await app.service.runSearch();

    expect(app.missed()).toBe(0);
  });

  test.each(["blocked", "unavailable", "linkHost", "credentials", "badResponse"] as const)(
    "a source that fails as %s does not hold back a miss",
    async (kind) => {
      const app = await boot();
      app.account.results = [];
      app.second.onSearch = (): never => {
        throw new SubtitleProviderError(kind, "No");
      };

      await app.service.runSearch();

      expect(app.missed()).toBe(1);
    },
  );

  test("the only source that answered failing to deliver leaves no miss", async () => {
    const app = await boot();
    app.second.on = false;
    app.account.results = [candidate()];
    app.account.onDownload = (): never => {
      throw new SubtitleProviderError("unavailable", "Down");
    };

    await app.service.runSearch();

    expect(app.account.downloads).toEqual(["1"]);
    expect(app.missed()).toBe(0);
  });

  test("a source that is off is not asked and does not count against a miss", async () => {
    const app = await boot();
    app.account.results = [];
    app.second.on = false;

    await app.service.runSearch();

    expect(app.second.searches).toEqual([]);
    expect(app.missed()).toBe(1);
  });

  test("works without an account", async () => {
    const app = await boot();
    app.account.status = { status: "notConfigured", remaining: null };

    const stats = await app.service.runSearch();

    expect(app.account.searches).toEqual([]);
    expect(stats).toMatchObject({ downloaded: 1, stoppedBy: null });
    expect(app.second.downloads).toEqual(["g1"]);
  });

  test("a source out of quota is passed over without using up attempts", async () => {
    const app = await boot();
    app.account.results = [candidate(), candidate({ fileId: "2" })];
    app.account.onDownload = quota;

    const stats = await app.service.runSearch();

    expect(app.account.downloads).toEqual(["1"]);
    expect(app.second.downloads).toEqual(["g1"]);
    expect(stats).toMatchObject({ downloaded: 1, stoppedBy: null });
    expect(await app.page("/subtitles/history")).toContain('<td class="nowrap">Gestdown</td>');
  });

  test("takes at most two from the account and four in all", async () => {
    const app = await boot();
    app.account.results = ["1", "2", "3"].map((fileId) => candidate({ fileId }));
    app.second.results = ["g1", "g2", "g3"].map((fileId) => other(fileId));
    app.account.onDownload = (): string => "not a subtitle";
    app.second.onDownload = (): string => "not a subtitle";

    await app.service.runSearch();

    expect(app.account.downloads).toEqual(["1", "2"]);
    expect(app.second.downloads).toEqual(["g1", "g2"]);
  });

  test("the run ends once no source is usable", async () => {
    const app = await boot();
    await app.importVideo(app.addMovie("Dune"));
    app.account.status = { status: "notConfigured", remaining: null };
    app.second.onSearch = (): never => {
      app.second.status = {
        status: "parked",
        kind: "blocked",
        reason: "No",
        until: null,
        remaining: null,
      };
      throw new SubtitleProviderError("blocked", "No");
    };

    const stats = await app.service.runSearch();

    expect(stats.stoppedBy).toBe("blocked");
    expect(app.second.searches).toHaveLength(1);
  });

  test("prefers OpenSubtitles among equal results", async () => {
    const app = await boot();
    app.account.results = [candidate()];

    await app.service.runSearch();

    expect(app.account.downloads).toEqual(["1"]);
    expect(app.second.downloads).toEqual([]);
  });

  test("stops looking up ids for the rest of a run after a failure", async () => {
    const lines: string[] = [];
    let asked = 0;
    const app = await boot(
      {
        // eslint-disable-next-line eslint/require-await -- the provider is asynchronous
        getMovieExternalIds: async () => {
          asked += 1;
          throw new Error("TMDB is down");
        },
      } as unknown as MetadataProvider,
      createLogger({ level: "warn", sink: collectingSink(lines) }),
    );
    await app.importVideo(app.addMovie("Dune"));
    app.second.results = [];

    const stats = await app.service.runSearch();

    expect(stats.searched).toBe(2);
    expect(asked).toBe(1);
    expect(
      lines.filter((line) => parseLogLine(line).msg === "title ids could not be looked up"),
    ).toHaveLength(1);

    await app.service.manualSearch(app.videoId);
    expect(asked).toBe(2);
  });

  test("shows history from before there were several sources as OpenSubtitles", async () => {
    const app = await boot();
    app.db
      .query(
        `INSERT INTO subtitle_history
          (item_id, media_file_id, event, language, variant, release_name, provider_file_id, created_at)
          SELECT item_id, id, 'downloaded', 'en', 'normal', 'Old', '1', '2026-01-01T00:00:00Z'
          FROM media_files WHERE id = ?`,
      )
      .run(app.videoId);

    expect(await app.page("/subtitles/history")).toContain('<td class="nowrap">OpenSubtitles</td>');
  });

  test("searches with the ids TMDB knows", async () => {
    const app = await boot({
      // eslint-disable-next-line eslint/require-await -- the provider is asynchronous
      getMovieExternalIds: async () => ({ imdbId: "tt2543164" }),
    } as unknown as MetadataProvider);

    await app.service.manualSearch(app.videoId);

    expect(app.second.searches[0]).toMatchObject({
      imdbId: "tt2543164",
      tvdbId: null,
      title: "Arrival",
      year: 2020,
    });
    const html = await app.page(`/subtitles/files/${app.videoId}`);
    expect(html).toContain('<td class="nowrap">OpenSubtitles</td>');
    expect(html).toContain('<td class="nowrap">Gestdown</td>');
  });
});

describe("source pages", () => {
  test("show one state for each source", async () => {
    const app = await boot();
    app.account.status = { status: "notConfigured", remaining: null };

    const ready = await app.page("/subtitles");
    app.second.status = {
      status: "parked",
      kind: "blocked",
      reason: "Gestdown refused the request",
      until: Date.parse("2030-01-01T00:00:00Z"),
      remaining: null,
    };
    const paused = await app.page("/subtitles");
    app.second.on = false;
    const off = await app.page("/subtitles");

    expect(ready).toContain(">Not set up<");
    expect(ready).toContain(">Ready<");
    expect(ready).toContain("Search now");
    expect(paused).toContain(">Paused until ");
    expect(paused).not.toContain("Search now");
    expect(off).toContain(">Off<");
  });

  test("start with choosing languages, account or not", async () => {
    const app = await boot();
    app.account.status = { status: "notConfigured", remaining: null };
    app.wishLanguages();

    expect(await app.page("/subtitles")).toContain("Choose languages");
  });

  test("switch Gestdown off and on", async () => {
    const app = await boot();
    const form = { minimumMatch: "source" };

    expect(await app.page("/subtitles/settings")).toContain('name="gestdown" value="true" checked');
    await app.page("/subtitles/settings", form);
    expect(app.settings.get(SETTING_KEYS.gestdown)).toBe("false");
    await app.page("/subtitles/settings", { ...form, gestdown: "true" });
    expect(app.settings.get(SETTING_KEYS.gestdown)).toBe("true");
  });

  test("switch Subf2m off and on", async () => {
    const app = await boot();
    const form = { minimumMatch: "source" };

    expect(await app.page("/subtitles/settings")).toContain('name="subf2m" value="true" checked');
    await app.page("/subtitles/settings", form);
    expect(app.settings.get(SETTING_KEYS.subf2m)).toBe("false");
    await app.page("/subtitles/settings", { ...form, subf2m: "true" });
    expect(app.settings.get(SETTING_KEYS.subf2m)).toBe("true");
  });
});
