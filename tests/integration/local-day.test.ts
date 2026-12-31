/* eslint-disable import/max-dependencies -- one clock, checked across the whole app */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AnyElysia } from "elysia";
import {
  APP_SETTINGS,
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSettingsService,
  createWanted,
  loadConfig,
  runMigrations,
} from "../../src/core";
import { todayIn } from "../../src/core/day";
import { listLibrary } from "../../src/core/library/listing";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { ALL_MODULES } from "../../src/modules";
import { tvRoutes } from "../../src/modules/tv/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";
import { seedAlbum } from "../fixtures/music";
import { addSeries } from "../fixtures/series";

const databases: TestDatabase[] = [];

afterEach(() => {
  setSystemTime();
  for (const database of databases.splice(0)) {
    database.close();
  }
});

interface Harness {
  readonly db: TestDatabase["db"];
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly library: ReturnType<typeof createLibraryRepository>;
  readonly grabDecision: ReturnType<typeof testGrabDecision>;
  readonly shell: ReturnType<typeof createApp>;
  readonly tv: ReturnType<typeof tvRoutes>;
  readonly html: (app: AnyElysia, path: string) => Promise<string>;
  readonly post: (app: AnyElysia, path: string, form: Readonly<Record<string, string>>) => Promise<string>;
}

function boot(zone: string): Harness {
  const database = createTestDatabase("cevarr-local-day-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  settings.set("general.timezone", zone);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const registry = createModuleRegistry({ manifests: ALL_MODULES, activeIds: ["tv", "movies"] });
  const shell = createApp({ db, logger, version: "0.1.0" });
  shell.use(
    withShellRoutes(shell, {
      db,
      logger,
      settings,
      downloadsService,
      metadata: {} as never,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  const grabDecision = testGrabDecision(db);
  const tvDeps = {
    db,
    logger,
    settings,
    library,
    releases,
    downloads,
    downloadsService,
    importPipeline: createImportPipeline({ db, downloads, library, settings }),
    grabDecision,
    metadata: createTmdbClient({ db, settings, logger }),
    indexers: createIndexerRegistry(db, logger, settings),
    config: loadConfig({ cwd: directory, env: { CEVARR_DATA_DIR: "." } }),
    tvdb: undefined,
  };
  const tv = tvRoutes(tvDeps);

  async function html(app: typeof shell, path: string): Promise<string> {
    const response = await app.handle(new Request(`http://localhost${path}`));
    expect(response.status).toBe(200);
    return response.text();
  }

  async function post(app: typeof shell, path: string, form: Readonly<Record<string, string>>): Promise<string> {
    const response = await app.handle(
      new Request(`http://localhost${path}`, { method: "POST", body: new URLSearchParams(form) }),
    );
    return decodeURIComponent(response.headers.get("set-cookie") ?? "");
  }

  return { db, settings, library, grabDecision, shell, tv, html, post };
}

/** The day some days after another, as calendar dates. */
function plusDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The episode ids the dashboard lists for the next seven days. */
function upcomingIds(html: string): number[] {
  const start = html.indexOf('id="upcoming-title"');
  const card = html.slice(start, html.indexOf('id="health-title"'));
  return [...card.matchAll(/#episode-(?<id>\d+)/gu)].map((match) => Number(match.groups?.id));
}

/** The words the calendar says for each episode, by episode id. */
function calendarStates(html: string): Record<string, string | undefined> {
  const entries = html.matchAll(/#episode-(?<id>\d+)"[\s\S]*?class="calendar__state [^"]*">\s*(?<state>[^<]*?)\s*</gu);
  return Object.fromEntries([...entries].map((match) => [match.groups?.id ?? "", match.groups?.state] as const));
}

/** The state word of one episode row of the series page. */
function rowState(html: string, episodeId: number): string {
  const start = html.indexOf(`id="episode-${String(episodeId)}"`);
  const row = html.slice(start, html.indexOf("</tr>", start));
  const cell = row.slice(row.indexOf("episodes__state"), row.indexOf("episodes__files"));
  return /On disk|Downloading|Missing|Not yet aired|No air date|Not monitored/u.exec(cell)?.[0] ?? "";
}

// Both are a few hours from midnight, on a day that is not the UTC one.
const CLOCKS = [
  { zone: "Pacific/Auckland", now: "2026-06-15T13:00:00Z", day: "2026-06-16" },
  { zone: "America/Los_Angeles", now: "2026-06-16T02:00:00Z", day: "2026-06-15" },
];

describe.each(CLOCKS)("the day in $zone", ({ zone, now, day }) => {
  test("is the same for wanted, the grab decision and every page", async () => {
    setSystemTime(new Date(now));
    const app = boot(zone);
    const show = addSeries(app.library, "Clock Show", [day, plusDays(day, 1)]);
    const [aired = 0, coming = 0] = show.episodeIds;
    const wanted = createWanted({ db: app.db, settings: app.settings });

    expect(wanted.missing("tv")).toEqual([{ itemId: show.id, episodeId: aired, versionId: null }]);
    expect(wanted.targets(show.id).map((target) => target.episodeId)).toEqual([aired]);
    expect(app.grabDecision.wantedTargets(show.id).map((target) => target.episodeId)).toEqual([aired]);

    const dashboard = await app.html(app.shell, "/");
    expect(upcomingIds(dashboard)).toEqual([aired, coming]);

    const series = await app.html(app.tv, `/tv/${String(show.id)}`);
    expect(rowState(series, aired)).toBe("Missing");
    expect(rowState(series, coming)).toBe("Not yet aired");

    const calendar = await app.html(app.shell, "/calendar");
    expect(calendarStates(calendar)).toEqual({ [aired]: "Missing", [coming]: "Not yet aired" });
    expect(calendar).toContain(`view=week&date=${day}`);

    const press = await app.post(app.tv, `/tv/${String(show.id)}/auto-search`, {
      episode: String(coming),
    });
    expect(press).toContain("Nothing wanted here: not aired yet.");
  });

  test("decides what an album has been released", () => {
    setSystemTime(new Date(now));
    const app = boot(zone);
    const [out = 0, later = 0] = [day, plusDays(day, 1)].map((releaseDate) =>
      seedAlbum(app.db, releaseDate, { releaseDate }),
    );

    const listed = listLibrary(app.db, app.settings, {
      module: "music",
      filter: "wanted",
      query: null,
      limit: 25,
      offset: 0,
    });

    expect(listed.items.map((item) => item.id)).toEqual([out]);
    expect(app.grabDecision.wantedTargets(later)).toEqual([]);
  });

  test("is the one that unmonitoring what is wanted goes by", async () => {
    setSystemTime(new Date(now));
    const app = boot(zone);
    const show = addSeries(app.library, "Clock Show", [day, plusDays(day, 1)]);

    await app.post(app.shell, "/settings/library/unmonitor-wanted", { module: "both" });

    const monitored = app.library.findEpisodesBySeries(show.id).map((row) => row.monitored);
    expect(monitored).toEqual([false, true]);
  });
});

// The clocks go forward or back within the seven days that follow.
describe.each([
  { zone: "Pacific/Auckland", now: "2026-09-24T12:30:00Z", day: "2026-09-25" },
  { zone: "Pacific/Auckland", now: "2026-04-01T11:30:00Z", day: "2026-04-02" },
  { zone: "America/Los_Angeles", now: "2026-03-06T07:30:00Z", day: "2026-03-05" },
  { zone: "America/Los_Angeles", now: "2026-10-30T06:30:00Z", day: "2026-10-29" },
])("the next seven days in $zone from $day", ({ zone, now, day }) => {
  test("skip and repeat no day", async () => {
    setSystemTime(new Date(now));
    const app = boot(zone);
    // The day before, the two days around the change, both ends of the window and the day after it.
    const days = [-1, 0, 1, 2, 7, 8].map((offset) => plusDays(day, offset));
    const show = addSeries(app.library, "Clock Show", days);

    const dashboard = await app.html(app.shell, "/");

    expect(todayIn(zone)).toBe(day);
    expect(upcomingIds(dashboard)).toEqual(show.episodeIds.slice(1, 5));
  });
});

describe("a time zone setting that names no zone", () => {
  test.each(["", "Nowhere/City", "<b>"])("%p counts the day in UTC", async (zone) => {
    setSystemTime(new Date("2026-06-15T23:30:00Z"));
    const app = boot(zone);
    const show = addSeries(app.library, "Clock Show", ["2026-06-15", "2026-06-16"]);
    const [aired = 0] = show.episodeIds;
    const wanted = createWanted({ db: app.db, settings: app.settings });

    expect(wanted.missing("tv")).toEqual([{ itemId: show.id, episodeId: aired, versionId: null }]);
    expect(upcomingIds(await app.html(app.shell, "/"))).toEqual([...show.episodeIds]);
  });
});

describe("calendar and series page words", () => {
  test("are the same for what is not monitored", async () => {
    setSystemTime(new Date("2026-06-17T12:00:00Z"));
    const app = boot("UTC");
    const off = addSeries(app.library, "<Off> Series", ["2026-06-15"]);
    app.library.updateItemMonitor(off.id, false);
    const season = addSeries(app.library, "Off Season", ["2026-06-16", "2026-06-20"]);
    const [seasonRow] = app.library.findEpisodesBySeries(season.id);
    app.library.updateSeasonMonitor(seasonRow?.seasonId ?? 0, false);
    for (const episodeId of season.episodeIds) {
      app.library.updateEpisodeMonitor(episodeId, false);
    }
    const episode = addSeries(app.library, "Off Episode", ["2026-06-18"]);
    app.library.updateEpisodeMonitor(episode.episodeIds[0] ?? 0, false);
    const ids = [...off.episodeIds, ...season.episodeIds, ...episode.episodeIds];

    const week = await app.html(app.shell, "/calendar");
    expect(calendarStates(week)).toEqual(Object.fromEntries(ids.map((id) => [id, "Not monitored"])));
    expect(week).toContain("&lt;Off&gt; Series");
    expect(week).not.toContain("<Off>");

    const month = await app.html(app.shell, "/calendar?view=month");
    expect(month).not.toContain('<span class="sr-only">Missing</span>');
    expect(month).toMatch(/calendar__legend[\s\S]*?Not monitored[\s\S]*?<\/ul>/u);

    const series = await app.html(app.tv, `/tv/${String(off.id)}`);
    expect(rowState(series, off.episodeIds[0] ?? 0)).toBe("Not monitored");
  });
});
