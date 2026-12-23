/* eslint-disable import/max-dependencies -- the fixture seeds every store the decision reads */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  APP_SETTINGS,
  createDownloadRepository,
  createGrabDecision,
  createIndexerRegistry,
  createLibraryRepository,
  createLogger,
  createMediaFilesRepository,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  runMigrations,
  type DownloadRepository,
  type GrabDecision,
  type GrabPlan,
  type LibraryRepository,
  type MediaFilesRepository,
  type Release,
  type ReleasesRepository,
  type SeenReleases,
  type SettingsService,
} from "../../src/core";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

interface EpisodeSeed {
  readonly season?: number;
  readonly number: number;
  readonly airDate?: string | null;
  readonly monitored?: boolean;
  readonly seasonMonitored?: boolean;
  readonly tvdbNumber?: number;
  readonly tvdbSeason?: number;
}

interface FileSeed {
  readonly name: string;
  readonly quality?: string | null;
  readonly language?: string;
  /** Episode numbers of season 1 the file is linked to; none for an unlinked file. */
  readonly episodes?: readonly number[];
  readonly sourceDownloadId?: number;
}

function release(title: string, overrides: Partial<Release> = {}): Release {
  return {
    title,
    size: 1000,
    seeders: 10,
    leechers: 0,
    peers: 10,
    infohash: null,
    guid: null,
    indexer: "Low",
    category: null,
    publishDate: null,
    link: `magnet:?xt=urn:btih:${title}`,
    ...overrides,
  };
}

interface Harness {
  readonly db: Database;
  readonly decision: GrabDecision;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly downloads: DownloadRepository;
  readonly mediaFiles: MediaFilesRepository;
  readonly seenReleases: SeenReleases;
  readonly settings: SettingsService;
  readonly clientId: number;
  readonly lowId: number;
  readonly highId: number;
}

function boot(): Harness {
  const { db } = createTestDatabase("cevarr-grab-decision-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = createLogger({ level: "error", sink: discardLogLine });
  const settings = createSettingsService(db, APP_SETTINGS);
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const mediaFiles = createMediaFilesRepository(db);
  const seenReleases = createSeenReleases(db);
  const indexers = createIndexerRegistry(db, logger, settings);
  const [low, high] = ["Low", "High"].map((name, priority) =>
    indexers.add({
      name,
      url: `http://${name}.test`,
      apiKey: null,
      enabled: true,
      priority,
      mediaScope: "both",
      rateLimitMs: 0,
    }),
  );
  const client = downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://client.test",
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const decision = createGrabDecision({
    db,
    library,
    releases,
    downloads,
    indexers,
    seenReleases,
    settings,
    logger,
  });

  return {
    db,
    decision,
    library,
    releases,
    downloads,
    mediaFiles,
    seenReleases,
    settings,
    clientId: client.id,
    lowId: low?.id ?? 0,
    highId: high?.id ?? 0,
  };
}

function addItem(h: Harness, module: "movies" | "tv", title: string): number {
  return h.library.upsertItem({
    module,
    type: module === "tv" ? "series" : "movie",
    title,
    sortTitle: title,
    year: module === "tv" ? 2020 : 1999,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: title,
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  }).id;
}

function addSeries(h: Harness, seeds: readonly EpisodeSeed[]): number {
  const itemId = addItem(h, "tv", "The Show");
  const numbers = [...new Set(seeds.map((seed) => seed.season ?? 1))];
  h.library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: "2020-01-01",
    status: "",
    seasons: numbers.map((seasonNumber) => {
      const inSeason = seeds.filter((seed) => (seed.season ?? 1) === seasonNumber);
      return {
        seasonNumber,
        title: `Season ${String(seasonNumber)}`,
        overview: "",
        posterPath: "",
        monitored: inSeason.every((seed) => seed.seasonMonitored ?? true),
        episodes: inSeason.map((seed) => ({
          episodeNumber: seed.number,
          title: `Episode ${String(seed.number)}`,
          airDate: seed.airDate === undefined ? "2020-01-01" : seed.airDate,
          overview: "",
          stillPath: "",
          monitored: seed.monitored ?? true,
          absoluteNumber: null,
          tvdbSeasonNumber:
            seed.tvdbNumber === undefined ? null : (seed.tvdbSeason ?? seasonNumber),
          tvdbEpisodeNumber: seed.tvdbNumber ?? null,
          tvdbEpisodeId: seed.tvdbNumber ?? null,
        })),
      };
    }),
  });
  return itemId;
}

function episodeId(h: Harness, itemId: number, number: number): number {
  const episode = h.library
    .findEpisodesBySeries(itemId)
    .find((entry) => entry.episodeNumber === number);
  if (episode === undefined) {
    throw new Error("expected the episode");
  }
  return episode.id;
}

function addFile(h: Harness, itemId: number, seed: FileSeed): void {
  const file = h.mediaFiles.createMediaFile({
    itemId,
    path: `/media/${seed.name}`,
    relativePath: seed.name,
    size: 1000,
    quality: seed.quality ?? null,
    codec: null,
    hdr: null,
    language: seed.language ?? null,
    releaseGroup: null,
    sourceDownloadId: seed.sourceDownloadId ?? null,
  });
  for (const number of seed.episodes ?? []) {
    h.mediaFiles.linkEpisode({ mediaFileId: file.id, episodeId: episodeId(h, itemId, number) });
  }
}

function addDownload(
  h: Harness,
  itemId: number,
  options: { readonly title: string; readonly status: string; readonly episode?: number },
): void {
  h.downloads.createDownload({
    itemId,
    episodeId: options.episode === undefined ? null : episodeId(h, itemId, options.episode),
    indexerId: null,
    downloadClientId: h.clientId,
    releaseTitle: options.title,
    clientId: options.title,
    category: "tv",
    status: options.status,
    size: 1000,
  });
}

/** Episode numbers with a wanted target. */
function wanted(h: Harness, itemId: number): number[] {
  const ids = new Set(h.decision.wantedTargets(itemId).map((target) => target.episodeId));
  return h.library
    .findEpisodesBySeries(itemId)
    .filter((episode) => ids.has(episode.id))
    .map((episode) => episode.episodeNumber);
}

function age(h: Harness, guid: string, minutes: number): void {
  h.db
    .prepare("UPDATE seen_releases SET first_seen_at = ? WHERE guid = ?")
    .run(new Date(Date.now() - minutes * 60_000).toISOString(), guid);
}

function strictMovieProfile(
  releases: ReturnType<typeof createReleasesRepository>,
  { itemId, languages = [] }: { readonly itemId: number; readonly languages?: string[] },
): void {
  const profile = releases.createQualityProfile({
    name: "2160p",
    mediaType: "movies",
    qualities: [
      { resolution: "2160p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages,
    cutoff: 0,
  });
  releases.setItemQualityProfile(itemId, profile.id);
}

function titles(plan: GrabPlan): string[] {
  return plan.grabs.map((grab) => grab.release.title);
}

describe("grab decision: wanted episodes", () => {
  test("the second episode is grabbed when the first has a file", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
    addFile(h, id, { name: "The.Show.S01E01.mkv", quality: "1080p BluRay", episodes: [1] });

    const plan = h.decision.plan("tv", [
      release("The.Show.S01E01.1080p.BluRay"),
      release("The.Show.S01E02.1080p.BluRay"),
    ]);

    expect(titles(plan)).toEqual(["The.Show.S01E02.1080p.BluRay"]);
    expect(plan.grabs[0]?.target.episodeId).toBe(episodeId(h, id, 2));
  });

  test("unmonitored, future and undated episodes are not wanted", () => {
    const h = boot();
    const id = addSeries(h, [
      { number: 1, monitored: false },
      { number: 2, airDate: "2999-01-01" },
      { number: 3, airDate: null },
      { number: 4 },
      { season: 2, number: 5, seasonMonitored: false },
    ]);

    expect(wanted(h, id)).toEqual([4]);
  });

  test.each(["grabbed", "downloading", "paused", "completed"])(
    "a %s download blocks its episode",
    (status) => {
      const h = boot();
      const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
      addDownload(h, id, { title: "The.Show.S01E01.1080p.BluRay", status, episode: 1 });

      expect(wanted(h, id)).toEqual([2]);
    },
  );

  test("a failed download blocks nothing", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    addDownload(h, id, { title: "The.Show.S01E01.1080p.BluRay", status: "failed", episode: 1 });

    expect(wanted(h, id)).toEqual([1]);
  });

  test("a season-pack download blocks its season", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { season: 2, number: 2 }]);
    addDownload(h, id, { title: "The.Show.S01.1080p.BluRay", status: "downloading" });

    expect(wanted(h, id)).toEqual([2]);
  });

  test("a download without coordinates blocks the series", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    addDownload(h, id, { title: "The.Show.Complete.1080p.BluRay", status: "downloading" });

    expect(wanted(h, id)).toEqual([]);
  });

  test("a multi-episode download blocks each episode it names", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }, { number: 3 }]);
    addDownload(h, id, { title: "The.Show.S01E01-E02.1080p.BluRay", status: "downloading" });

    expect(wanted(h, id)).toEqual([3]);
  });

  test("an unlinked file blocks the episodes it names and is never upgraded", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }, { number: 3 }]);
    addFile(h, id, { name: "Season 01/The.Show.S01E01-E02.480p.HDTV.mkv" });

    expect(wanted(h, id)).toEqual([3]);
  });

  test("an unlinked file without coordinates blocks the series", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
    addFile(h, id, { name: "Season 01/pilot.mkv" });

    expect(wanted(h, id)).toEqual([]);
  });
});

describe("grab decision: upgrades", () => {
  test("a below-cutoff file is upgraded by a better release only", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    addFile(h, id, { name: "a.mkv", quality: "720p BluRay", episodes: [1] });

    const same = h.decision.plan("tv", [release("The.Show.S01E01.720p.BluRay")]);
    expect(titles(same)).toEqual([]);
    const better = h.decision.plan("tv", [release("The.Show.S01E01.1080p.WEB-DL")]);
    expect(titles(better)).toEqual(["The.Show.S01E01.1080p.WEB-DL"]);
  });

  test.each([
    ["at the cutoff", "1080p WEB-DL"],
    ["of unknown quality", null],
    ["outside the ladder", "480p DVD"],
  ])("a file %s is not upgraded", (_label, quality) => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    addFile(h, id, { name: "a.mkv", quality, episodes: [1] });

    expect(wanted(h, id)).toEqual([]);
  });

  test("a multi-episode file is not upgraded", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
    addFile(h, id, { name: "a.mkv", quality: "720p WEB-DL", episodes: [1, 2] });

    expect(wanted(h, id)).toEqual([]);
  });

  test("no stopgap replaces an existing file", () => {
    const h = boot();
    const id = addItem(h, "movies", "The Film");
    addFile(h, id, { name: "a.mkv", quality: "1080p WEB-DL" });
    h.settings.set("downloads.delayMinutes", "30");
    strictMovieProfile(h.releases, { itemId: id });
    const stopgap = release("The.Film.1999.1080p.WEB-DL");
    h.seenReleases.mark(h.lowId, stopgap.title);
    age(h, stopgap.title, 60);

    const plan = h.decision.plan("movies", [stopgap]);

    expect(plan.grabs).toEqual([]);
    expect(plan.held).toEqual([]);
  });
});

describe("grab decision: choosing", () => {
  test("the best release wins over the first, then the higher indexer priority", () => {
    const h = boot();
    addItem(h, "movies", "The Film");

    const plan = h.decision.plan("movies", [
      release("The.Film.1999.1080p.WEB-DL"),
      release("The.Film.1999.2160p.BluRay-LOW"),
      release("The.Film.1999.2160p.BluRay-HIGH", { indexer: "High" }),
    ]);

    expect(titles(plan)).toEqual(["The.Film.1999.2160p.BluRay-HIGH"]);
    expect(plan.grabs[0]?.indexerId).toBe(h.highId);
  });

  test("two releases of one episode give one grab", () => {
    const h = boot();
    addSeries(h, [{ number: 1 }]);

    const plan = h.decision.plan("tv", [
      release("The.Show.S01E01.1080p.BluRay-A"),
      release("The.Show.S01E01.1080p.BluRay-B"),
    ]);

    expect(plan.grabs).toHaveLength(1);
  });

  test("releases without a link and blocklisted ones are dropped", () => {
    const h = boot();
    const id = addItem(h, "movies", "The Film");
    h.releases.addToBlocklist({
      itemId: id,
      releaseTitle: "The.Film.1999.2160p.BluRay",
      indexerId: null,
      reason: "failed",
    });

    const plan = h.decision.plan("movies", [
      release("The.Film.1999.2160p.BluRay"),
      release("The.Film.1999.1080p.BluRay-NOLINK", { link: null }),
    ]);

    expect(plan.grabs).toEqual([]);
  });

  test("a below-cutoff release is held, then grabbed once aged", () => {
    const h = boot();
    const id = addItem(h, "movies", "The Film");
    h.settings.set("downloads.delayMinutes", "30");
    strictMovieProfile(h.releases, { itemId: id });
    const stopgap = release("The.Film.1999.1080p.WEB-DL");
    h.seenReleases.mark(h.lowId, stopgap.title);

    const young = h.decision.plan("movies", [stopgap]);
    age(h, stopgap.title, 31);
    const aged = h.decision.plan("movies", [stopgap]);

    expect(young.grabs).toEqual([]);
    expect(young.held).toEqual([{ release: stopgap, delayMinutes: 30 }]);
    expect(titles(aged)).toEqual([stopgap.title]);
  });

  test("a TVDB-numbered release maps to the right episode", () => {
    const h = boot();
    const id = addSeries(h, [
      { number: 1, tvdbNumber: 1 },
      { number: 2, tvdbNumber: 3 },
    ]);

    const plan = h.decision.plan("tv", [release("The.Show.S01E03.1080p.BluRay")]);

    expect(plan.grabs[0]?.target.episodeId).toBe(episodeId(h, id, 2));
  });

  test("a plan limited to one item ignores the others", () => {
    const h = boot();
    addItem(h, "movies", "The Film");
    const other = addItem(h, "movies", "Another");

    const plan = h.decision.plan("movies", [release("The.Film.1999.2160p.BluRay")], {
      itemId: other,
    });

    expect(plan.grabs).toEqual([]);
  });
});

describe("grab decision: repeats and ambiguity", () => {
  test.each(["imported", "deleted", "failed"])(
    "a release with a %s download is not grabbed again",
    (status) => {
      const h = boot();
      const id = addSeries(h, [{ number: 1 }]);
      const title = "The.Show.S01E01.1080p.WEB-DL";
      addDownload(h, id, { title, status, episode: 1 });

      const planned = h.decision.plan("tv", [release(title)]);

      expect(titles(planned)).toEqual([]);
      expect(h.decision.rank(id, [release(title)])).toHaveLength(1);
    },
  );

  test("the source release's quality counts when it beats the file's", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    const source = h.downloads.createDownload({
      itemId: id,
      episodeId: episodeId(h, id, 1),
      indexerId: null,
      downloadClientId: h.clientId,
      releaseTitle: "The.Show.S01E01.1080p.WEB-DL",
      clientId: "source",
      category: "tv",
      status: "imported",
      size: 1000,
    });
    addFile(h, id, {
      name: "a.mkv",
      quality: "720p WEB-DL",
      episodes: [1],
      sourceDownloadId: source.id,
    });

    expect(wanted(h, id)).toEqual([]);
  });

  test("an unlinked file named by TVDB numbers blocks its episode", () => {
    const h = boot();
    const id = addSeries(h, [
      { number: 1, tvdbNumber: 1, tvdbSeason: 2 },
      { number: 2, tvdbNumber: 2, tvdbSeason: 2 },
    ]);
    addFile(h, id, { name: "The.Show.S02E01.mkv" });
    addFile(h, id, { name: "The.Show.S00E09.mkv" });

    expect(wanted(h, id)).toEqual([2]);
  });

  test("an unlinked file naming an unknown episode blocks the series", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
    addFile(h, id, { name: "The.Show.S05E09.mkv" });

    expect(wanted(h, id)).toEqual([]);
  });

  test("SxxEyy wins over a number pair in the episode title", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }]);
    addFile(h, id, { name: "The Show - S01E01 - The 4x100 Relay.mkv" });

    expect(wanted(h, id)).toEqual([2]);
  });

  test("a multi-episode release is never planned", () => {
    const h = boot();
    addSeries(h, [{ number: 1 }, { number: 2 }]);

    const plan = h.decision.plan("tv", [release("The.Show.S01E01-E02.1080p.WEB-DL")]);

    expect(plan.grabs).toEqual([]);
  });

  test("a multi-episode download with an episode blocks every episode it names", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }, { number: 3 }]);
    addDownload(h, id, {
      title: "The.Show.S01E01-E02.1080p.WEB-DL",
      status: "downloading",
      episode: 1,
    });

    expect(wanted(h, id)).toEqual([3]);
  });

  test("a linked multi-episode file covers every episode its name has", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }, { number: 2 }, { number: 3 }]);
    addFile(h, id, { name: "The.Show.S01E01-E02.720p.WEB-DL.mkv", episodes: [1] });

    expect(wanted(h, id)).toEqual([3]);
  });

  test("a stopgap in another language is neither held nor grabbed", () => {
    const h = boot();
    const id = addItem(h, "movies", "The Film");
    h.settings.set("downloads.delayMinutes", "30");
    strictMovieProfile(h.releases, { itemId: id, languages: ["en"] });
    const german = release("The.Film.1999.German.1080p.WEB-DL");
    h.seenReleases.mark(h.lowId, german.title);
    age(h, german.title, 60);

    const plan = h.decision.plan("movies", [german]);

    expect(plan).toEqual({ grabs: [], held: [] });
  });
});

/** An English film whose profile looks for a French dub first. */
function dubbed(language: string, quality = "2160p BluRay"): { h: Harness; id: number } {
  const h = boot();
  const id = addItem(h, "movies", "The Film");
  h.db.query("UPDATE items SET original_language = 'en' WHERE id = ?").run(id);
  strictMovieProfile(h.releases, { itemId: id, languages: ["fr", "original"] });
  addFile(h, id, { name: "film.mkv", quality, language });
  return { h, id };
}

function plannedFilms(h: Harness, ...names: string[]): string[] {
  const found = names.map((name) => release(`The.Film.1999.${name}`));
  return titles(h.decision.plan("movies", found));
}

describe("grab decision: audio languages", () => {
  test("the original is replaced once the dub appears, and then kept", () => {
    const { h } = dubbed("en");
    expect(plannedFilms(h, "2160p.BluRay")).toEqual([]);
    expect(plannedFilms(h, "FRENCH.2160p.BluRay")).toEqual(["The.Film.1999.FRENCH.2160p.BluRay"]);

    const { h: done, id } = dubbed("en,fr");
    expect(done.decision.wantedTargets(id)).toEqual([]);
  });

  test("a release that may hold the dub is no reason to replace a file", () => {
    const { h } = dubbed("en");
    expect(plannedFilms(h, "MULTi.2160p.BluRay")).toEqual([]);
    expect(plannedFilms(h, "MULTi.VFF.2160p.BluRay")).toHaveLength(1);
  });

  test("a better quality never costs the dub", () => {
    const { h } = dubbed("fr", "1080p WEB-DL");
    expect(plannedFilms(h, "2160p.BluRay")).toEqual([]);
    expect(plannedFilms(h, "FRENCH.2160p.BluRay")).toHaveLength(1);
  });

  test("a dub below the cutoff does not replace a file", () => {
    const { h } = dubbed("en");
    h.settings.set("downloads.delayMinutes", "30");
    const dub = release("The.Film.1999.FRENCH.1080p.WEB-DL");
    h.seenReleases.mark(h.lowId, dub.title);
    age(h, dub.title, 60);
    expect(h.decision.plan("movies", [dub])).toEqual({ grabs: [], held: [] });
  });

  test("a stand-in for a failed dub is no original again", () => {
    const { h, id } = dubbed("en");
    const failed = "The.Film.1999.FRENCH.2160p.BluRay-A";
    addDownload(h, id, { title: failed, status: "failed" });
    const original = release("The.Film.1999.2160p.BluRay-B");
    const dub = release("The.Film.1999.FRENCH.2160p.BluRay-C");
    const options = { currentTitle: failed, excludeTitles: new Set<string>() };
    expect(h.decision.replacement(id, { ...options, releases: [original] })).toBeNull();
    expect(h.decision.replacement(id, { ...options, releases: [original, dub] })).toBe(dub);
  });
});

/** A Japanese item with titles in four languages, whose profile takes these. */
function translatedItem(h: Harness, module: "movies" | "tv", languages: readonly string[]): number {
  const title = module === "tv" ? "The Show" : "Spirited Away";
  const id = addItem(h, module, title);
  const item = h.library.findItemById(id);
  if (item === null) {
    throw new Error("expected the item");
  }
  h.library.upsertItem({
    ...item,
    originalLanguage: "ja",
    titles: [
      { language: "ja", title: "Sen to Chihiro" },
      { language: "en", title },
      { language: "fr", title: "Le Voyage de Chihiro" },
      { language: "de", title: "Chihiros Reise ins Zauberland" },
    ],
  });
  const profile = h.releases.createQualityProfile({
    name: `Dubbed ${module}`,
    mediaType: module,
    qualities: [
      { resolution: "2160p", source: "BluRay" },
      { resolution: "1080p", source: "BluRay" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages,
    cutoff: 1,
  });
  h.releases.setItemQualityProfile(id, profile.id);
  return id;
}

describe("grab decision: translated titles", () => {
  test("a film is found by its title in a chosen or the original language", () => {
    const h = boot();
    const id = translatedItem(h, "movies", ["de"]);
    const names = (...found: string[]): string[] =>
      titles(
        h.decision.plan(
          "movies",
          found.map((name) => release(name)),
          { itemId: id },
        ),
      );

    const german = "Chihiros.Reise.ins.Zauberland.1999.German.2160p.BluRay-A";
    expect(names(german)).toEqual([german]);
    expect(names("Sen.to.Chihiro.1999.German.2160p.BluRay-B")).toHaveLength(1);
    // Neither a language that is not chosen nor a title without its year is enough.
    expect(names("Le.Voyage.de.Chihiro.1999.German.2160p.BluRay-C")).toEqual([]);
    expect(names("Sen.to.Chihiro.German.2160p.BluRay-D")).toEqual([]);
  });

  test("a series is found by its other title, and another one by its own first", () => {
    const h = boot();
    const id = addSeries(h, [{ number: 1 }]);
    translatedItem(h, "tv", ["de"]);
    const name = "Chihiros.Reise.ins.Zauberland.S01E01.German.1080p.BluRay";
    expect(h.decision.plan("tv", [release(name)]).grabs[0]?.target.itemId).toBe(id);

    addItem(h, "tv", "Chihiros Reise ins Zauberland");
    expect(h.decision.plan("tv", [release(name)]).grabs).toEqual([]);
  });

  test("searches ask for the own title and at most two others", () => {
    const h = boot();
    const id = translatedItem(h, "movies", ["de", "fr"]);
    const item = h.library.findItemById(id);
    if (item === null) {
      throw new Error("expected the film");
    }
    expect(h.decision.queries(item)).toEqual([
      "Spirited Away 1999",
      "Chihiros Reise ins Zauberland 1999",
      "Le Voyage de Chihiro 1999",
    ]);
    expect(h.decision.queries(item, "S01E02")[1]).toBe("Chihiros Reise ins Zauberland S01E02");
    h.releases.setItemQualityProfile(id, null);
    expect(h.decision.queries(item, "")).toEqual(["Spirited Away"]);
  });

  test("a release found by two searches is planned once", () => {
    const h = boot();
    addItem(h, "movies", "The Film");
    const found = release("The.Film.1999.2160p.BluRay");
    expect(h.decision.plan("movies", [found, { ...found }]).grabs[0]?.fallbacks).toEqual([]);
  });
});
