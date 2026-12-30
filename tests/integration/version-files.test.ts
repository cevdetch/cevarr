/* eslint-disable import/max-dependencies -- the files of a version come in over the whole app */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LibraryModule } from "../../src/core/libraries";
import { versionOfFile } from "../../src/core/library/version-names";
import { createVersionsRepository } from "../../src/core/library/versions";
import type { ItemVersion } from "../../src/core/library/versions";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { findSidecars } from "../../src/modules/subtitles/sidecars";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import { importInApp } from "../fixtures/old-app";
import { startRadarr } from "../fixtures/radarr";
import type { RadarrMovie } from "../fixtures/radarr";
import { scanInApp } from "../fixtures/scan";
import { startSonarr } from "../fixtures/sonarr";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

const metadata = {
  searchMovies: async () => {
    await Bun.sleep(1);
    return [{ id: "1", title: "Heat", year: 1995, overview: "", posterPath: null }];
  },
  getSeries: async () => {
    await Bun.sleep(1);
    throw new Error("TMDB is down");
  },
  getMovie: async () => {
    await Bun.sleep(1);
    throw new Error("TMDB is down");
  },
} as unknown as MetadataProvider;

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
async function boot(modules: readonly string[] = ["movies"]) {
  const app = await bootLibraryApp({ metadata, modules });
  cleanups.push(app.close);
  const versions = createVersionsRepository(app.db);
  const profile = (name: string, mediaType: LibraryModule, resolution: string): number =>
    app.releases.createQualityProfile({
      name,
      mediaType,
      qualities: [{ resolution, source: "WEB-DL" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    }).id;
  const folder = (module: LibraryModule, files: readonly string[] = []): ReturnType<typeof scanInApp> => {
    const made = scanInApp(app, module, Object.fromEntries(files.map((name) => [name, name])));
    cleanups.push(() => {
      rmSync(made.root, { recursive: true, force: true });
    });
    return made;
  };
  /** The film number 1 at TMDB. */
  const addHeat = (): number => {
    const id = app.addMovie("Heat");
    app.db.run("UPDATE items SET provider_id = '1' WHERE id = ?", [id]);
    return id;
  };
  /** The listed files, each with the name of its version. */
  const files = (): readonly (readonly [string, string | null])[] =>
    app.db
      .query<{ path: string; version: string | null }, []>(
        "SELECT f.path, v.name AS version FROM media_files f LEFT JOIN item_versions v ON v.id = f.version_id",
      )
      .all()
      .map((row) => [path.basename(row.path), row.version] as const)
      .toSorted(([a], [b]) => (a < b ? -1 : 1));
  const addListed = (itemId: number, file: string, versionId: number | null = null): number => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, file);
    const id = app.addFile(itemId, path.basename(file), { path: file });
    app.db.query("UPDATE media_files SET version_id = ? WHERE id = ?").run(versionId, id);
    return id;
  };
  const add4k = (itemId: number, more: Partial<ItemVersion> = {}): ItemVersion =>
    versions.add({ itemId, name: "4K", qualityProfileId: null, ...more });
  return { ...app, app, versions, profile, folder, addHeat, files, addListed, add4k };
}

describe("the name of a file", () => {
  const versions = [
    { id: 1, name: "4K" },
    { id: 2, name: "Director's Cut" },
    { id: 3, name: "A: B" },
  ];

  test.each([
    ["Heat (1995) - 4K.mkv", 1],
    ["Heat (1995) - 4k (2).mkv", 1],
    ["Heat (1995) - Director's Cut.mkv", 2],
    ["Heat (1995) 4K.mkv", null],
    ["Heat (1995) - 4K HDR.mkv", null],
    ["Heat (1995).mkv", null],
    [" - 4K.mkv", null],
  ])("%s", (file, id) => {
    expect(versionOfFile(`/movies/${file}`, versions)?.id ?? null).toBe(id);
  });
});

describe("a scan", () => {
  test("gives each file to the version it is named after", async () => {
    const app = await boot();
    const heat = app.addHeat();
    app.add4k(heat);
    const scan = app.folder("movies", ["Heat (1995)/Heat (1995).mkv", "Heat (1995)/Heat (1995) - 4K.mkv"]);
    const session = await scan.start();
    await scan.settled(session);
    await app.post(`${session}/confirm-sure`);
    await scan.settled(session);
    expect(app.files()).toEqual([
      ["Heat (1995) - 4K.mkv", "4K"],
      ["Heat (1995).mkv", null],
    ]);
  });
});

describe("a new version", () => {
  test("gets the files that carry its name, but not those downloaded for the title", async () => {
    const app = await boot();
    const heat = app.addHeat();
    const { root } = app.folder("movies");
    for (const name of ["Heat.mkv", "Heat - 4K.mkv", "Heat - UHD.mkv"]) {
      app.addListed(heat, path.join(root, name));
    }
    const client = app.insert("download_clients", {
      name: "Client",
      type: "qbittorrent",
      base_url: "",
      username: "",
      password: "",
      created_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    const { id: download } = app.downloads.createDownload({
      itemId: heat,
      episodeId: null,
      indexerId: null,
      downloadClientId: client,
      releaseTitle: "Heat",
      clientId: "1",
      category: "",
      status: "imported",
      size: 0,
    });
    app.db.run("UPDATE media_files SET source_download_id = ? WHERE path LIKE '%UHD%'", [download]);

    const added = await app.post(`/movies/${String(heat)}/versions`, [["name", "4K"]]);
    expect(flashOf(added)).toContain("1 file with that name belongs to it now.");
    const other = await app.post(`/movies/${String(heat)}/versions`, [["name", "UHD"]]);
    expect(flashOf(other)).not.toContain("with that name");

    expect(app.files()).toEqual([
      ["Heat - 4K.mkv", "4K"],
      ["Heat - UHD.mkv", null],
      ["Heat.mkv", null],
    ]);
  });
});

// eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
async function bootNamed() {
  const app = await boot();
  const heat = app.addHeat();
  const { root } = app.folder("movies");
  const { id } = app.add4k(heat);
  const own = path.join(root, "Heat/Heat.mkv");
  const video = path.join(root, "Heat/Heat - 4K.mkv");
  app.addListed(heat, own);
  app.addListed(heat, video, id);
  const beside = path.join(root, "Heat/Heat - 4K.en.srt");
  writeFileSync(beside, "subtitle");
  const rename = async (name: string): Promise<Response> =>
    app.post(`/movies/${String(heat)}/versions/${String(id)}/edit`, [["name", name]]);
  return {
    ...app,
    heat,
    id,
    root,
    video,
    rename,
    onDisk: (): string[] => readdirSync(path.join(root, "Heat")).toSorted(),
  };
}

describe("renaming a version", () => {
  test("renames its files and their subtitles, and no others", async () => {
    const app = await bootNamed();
    const saved = await app.rename("Ultra: HD");
    expect(flashOf(saved)).toContain("1 file renamed.");
    const [own, further, subtitle] = [
      "Heat.mkv",
      app.files().find(([, version]) => version !== null)?.[0] ?? "",
      app.onDisk().find((name) => name.endsWith(".srt")),
    ];
    expect(app.files()).toContainEqual([own, null]);
    expect(further).toStartWith("Heat - Ultra");
    expect(subtitle).toBe(further.replace(".mkv", ".en.srt"));
    expect(app.onDisk()).toHaveLength(3);
    expect(app.onDisk()).toContain(further);
    const stored = app.db.query("SELECT relative_path FROM media_files WHERE version_id IS NOT NULL").values();
    expect(stored).toEqual([[path.join("Heat", further)]]);
  });

  test("changes nothing when a name is taken or a file is gone", async () => {
    const app = await bootNamed();
    writeFileSync(path.join(app.root, "Heat/Heat - UHD.en.srt"), "another");
    const before = app.onDisk();
    const taken = await app.rename("UHD");
    expect(taken.status).toBe(400);
    expect(await taken.text()).toContain("is there already. Nothing was changed.");
    expect(app.onDisk()).toEqual(before);

    rmSync(app.video);
    const gone = await app.rename("Ultra");
    expect(await gone.text()).toContain("is not on disk.");
    expect(app.versions.byId(app.id)?.name).toBe("4K");
    expect(app.files()).toContainEqual(["Heat - 4K.mkv", "4K"]);
  });

  test("leaves a file another app named as it is", async () => {
    const app = await bootNamed();
    const foreign = path.join(app.root, "Heat/Heat.2160p-GRP.mkv");
    app.addListed(app.heat, foreign, app.id);
    const saved = await app.rename("UHD");
    expect(saved.status).toBe(303);
    expect(existsSync(foreign)).toBe(true);
    expect(app.files()).toEqual([
      ["Heat - UHD.mkv", "UHD"],
      ["Heat.2160p-GRP.mkv", "UHD"],
      ["Heat.mkv", null],
    ]);
  });
});

describe("moving a series with versions", () => {
  test("gives each a profile of the other library, and takes that back", async () => {
    const app = await boot(["tv", "anime"]);
    const { root: tv } = app.folder("tv");
    const { root: anime } = app.folder("anime");
    const show = app.addSeries("Show");
    const [hd, uhd] = [app.profile("Small", "tv", "1080p"), app.profile("Big", "tv", "2160p")];
    const [same, like] = [app.profile("small", "anime", "2160p"), app.profile("Huge", "anime", "2160p")];
    const names = [
      app.add4k(show, { name: "HD", qualityProfileId: hd }),
      app.add4k(show, { qualityProfileId: uhd }),
      app.add4k(show, { name: "Any" }),
    ];
    app.addListed(show, path.join(tv, "Show/Show - 4K.mkv"), names[1]?.id ?? null);
    const profiles = (): (number | null)[] =>
      app.versions.ofItems([show]).map(({ qualityProfileId }) => qualityProfileId);
    const page = `/tv/${String(show)}/move/anime`;
    const { html } = await app.get(page);
    expect(html).toContain("HD, 4K and Any");
    const field = (name: string): string =>
      new RegExp(`name="${name}" value="(?<value>[^"]*)"`, "u").exec(html)?.groups?.value ?? "";

    const moved = await app.post(page, [
      ["listing", field("listing")],
      ["rootFolderId", field("rootFolderId")],
    ]);

    expect(existsSync(path.join(anime, "Show/Show - 4K.mkv"))).toBe(true);
    expect(app.files()).toEqual([["Show - 4K.mkv", "4K"]]);
    expect(profiles()[0]).toBe(same);
    expect([same, like]).toContain(profiles()[1] ?? 0);
    expect(profiles()[2]).toBeNull();

    await app.post(undoPath(moved));
    expect(existsSync(path.join(tv, "Show/Show - 4K.mkv"))).toBe(true);
    expect(profiles()).toEqual([hd, uhd, null]);
  });
});

describe("a second Radarr", () => {
  const HEAT: RadarrMovie = {
    tmdbId: 1,
    title: "Heat",
    path: "/movies/Heat (1995)",
    profile: 6,
    file: ["/movies/Heat (1995)/heat.2160p.mkv", "Bluray-2160p", "GRP"],
  };

  // eslint-disable-next-line typescript/explicit-function-return-type -- the fixture's shape is its return
  async function bootBoth(movies: readonly RadarrMovie[] = [HEAT]) {
    const app = await boot();
    const heat = app.addHeat();
    const { folderId } = app.folder("movies", ["Heat (1995)/heat.2160p.mkv"]);
    const { root } = app.folder("movies");
    app.addListed(heat, path.join(root, "Heat/Heat.mkv"));
    const radarr = startRadarr(movies);
    cleanups.push(radarr.stop);
    return { ...app, heat, folderId, ...importInApp(app.app, "radarr", radarr) };
  }

  test("leaves titles as they are until a version is named", async () => {
    const app = await bootBoth();
    const html = await app.preview();
    expect(html).toContain('name="version"');
    expect(html).toContain("There already");
    await app.run();
    expect(app.files()).toEqual([["Heat.mkv", null]]);
  });

  test("comes in as a version beside the files that are there", async () => {
    const app = await bootBoth();
    const profile = app.profile("Best films", "movies", "2160p");
    await app.preview();
    await app.post("/import/check", [
      ["root0", String(app.folderId)],
      ["profile0", String(profile)],
      ["version", " 4K "],
    ]);
    const checked = await app.settled();
    expect(checked).toContain("Add version");
    expect(checked).toContain('value="4K"');
    const report = await app.run(["version", "4K"]);
    expect(report).toContain("Version added");
    expect(app.files()).toEqual([
      ["Heat.mkv", null],
      ["heat.2160p.mkv", "4K"],
    ]);
    expect(app.versions.ofItems([app.heat])).toMatchObject([{ name: "4K", qualityProfileId: profile, monitor: true }]);

    // Once more finds it all there.
    await app.preview();
    await app.run(["version", "4k"]);
    expect(app.files()).toHaveLength(2);
    expect(app.versions.ofItems([app.heat])).toHaveLength(1);
  });

  test("asks for another name when it cannot be used", async () => {
    const app = await bootBoth();
    await app.preview();
    const refused = await app.post("/import/run", [["version", "main"]]);
    expect(flashOf(refused)).toContain("Choose another name.");
    expect(app.versions.ofItems([app.heat])).toEqual([]);
  });

  test("does not turn the files of the title into a version", async () => {
    const app = await bootBoth();
    app.db.run("DELETE FROM media_files");
    await app.preview();
    await app.run();
    expect(app.files()).toEqual([["heat.2160p.mkv", null]]);
    await app.preview();
    await app.run(["version", "4K"]);
    expect(app.files()).toEqual([["heat.2160p.mkv", null]]);
    expect(app.versions.ofItems([app.heat])).toEqual([]);
  });
});

describe("a second Sonarr", () => {
  test("links the files of its version to the episodes, and leaves the monitoring", async () => {
    const app = await boot(["tv"]);
    app.folder("tv", ["Show/one.mkv"]);
    const show = app.addSeries("Show");
    app.db.run("UPDATE items SET provider_id = '7' WHERE id = ?", [show]);
    const seasonId = app.addSeason(show, 1);
    const [first = 0, second = 0] = [1, 2].map((number) =>
      app.addEpisode({ seriesId: show, seasonId, number }, { airDate: `2017-01-0${String(number)}` }),
    );
    app.addFile(show, "Show S01E01E02.mkv", { episodes: [first, second] });
    const sonarr = startSonarr([
      {
        tmdbId: 7,
        title: "Show",
        episodes: [
          { season: 1, number: 1, airDate: "2017-01-01", file: "one.mkv" },
          { season: 1, number: 2, airDate: "2017-01-02", monitored: false },
        ],
      },
    ]);
    cleanups.push(sonarr.stop);
    const { preview, run } = importInApp(app.app, "sonarr", sonarr);
    await preview();
    await run(["version", "4K"]);

    const linked = app.db
      .query(
        `SELECT e.episode_id FROM episode_files e JOIN media_files f ON f.id = e.media_file_id
         WHERE f.version_id IS NOT NULL`,
      )
      .values();
    expect(linked).toEqual([[first]]);
    expect(app.library.findEpisodesBySeries(show).map(({ monitored }) => monitored)).toEqual([true, true]);
  });
});

test("the subtitles of a version are not those of the title", () => {
  const names = ["Heat.mkv", "Heat.en.srt", "Heat - 4K.mkv", "Heat - 4K.fr.srt"];
  const of = (videoName: string): string[] => findSidecars({ videoName, names }).map(({ name }) => name);
  expect(of("Heat.mkv")).toEqual(["Heat.en.srt"]);
  expect(of("Heat - 4K.mkv")).toEqual(["Heat - 4K.fr.srt"]);
});
