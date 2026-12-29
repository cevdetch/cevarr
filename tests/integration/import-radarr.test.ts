import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import type { MetadataProvider } from "../../src/core/metadata/types";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { RADARR_KEY, startRadarr } from "../fixtures/radarr";
import type { FakeRadarr, RadarrMovie } from "../fixtures/radarr";
import { scanInApp } from "../fixtures/scan";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

const DETAILS = {
  overview: "About it",
  posterPath: "/poster.jpg",
  releaseDate: "2000-01-05",
  runtime: 100,
  studio: "",
  certification: "",
  originalLanguage: "en",
  titles: [],
};

const metadata = {
  getMovie: async (id: string) => {
    await Bun.sleep(1);
    return { ...DETAILS, id, title: `Movie ${id}`, year: 2000 };
  },
} as unknown as MetadataProvider;

interface World {
  readonly app: LibraryApp;
  readonly radarr: FakeRadarr;
  readonly root: string;
  readonly folderId: number;
  readonly connect: (address?: string, apiKey?: string) => Promise<Response>;
  /** The page once nothing runs any more. */
  readonly settled: () => Promise<string>;
  /** Connects and returns the preview. */
  readonly preview: () => Promise<string>;
  /** Imports with what the preview suggests, or with these choices, and returns the report. */
  readonly run: (...choices: readonly (readonly [string, string])[]) => Promise<string>;
}

async function start(movies: readonly RadarrMovie[], files: readonly string[] = []): Promise<World> {
  const app = await bootLibraryApp({ metadata, modules: ["movies", "tv"] });
  const radarr = startRadarr(movies);
  const { root, folderId } = scanInApp(app, "movies", Object.fromEntries(files.map((name) => [name, "video"])));
  cleanups.push(app.close, radarr.stop, () => {
    rmSync(root, { recursive: true, force: true });
  });
  const connect: World["connect"] = async (address = radarr.address, apiKey = RADARR_KEY) => {
    const response = await app.post("/import/connect", [
      ["app", "radarr"],
      ["address", address],
      ["apiKey", apiKey],
    ]);
    return response;
  };
  const settled = async (): Promise<string> => {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- looks until the import rests
      const { html } = await app.get("/import");
      if (!html.includes("data-scan-running")) {
        return html;
      }
      // eslint-disable-next-line no-await-in-loop -- as above
      await Bun.sleep(2);
    }
  };
  return {
    app,
    radarr,
    root,
    folderId,
    connect,
    settled,
    preview: async (): Promise<string> => {
      const response = await connect();
      expect(response.status).toBe(303);
      return settled();
    },
    run: async (...choices): Promise<string> => {
      const { html } = await app.get("/import");
      const chosen = [...html.matchAll(/<select[^>]* name="(?<name>[^"]+)"[^>]*>(?<options>.*?)<\/select>/gsu)].map(
        ({ groups }): [string, string] => [
          groups?.name ?? "",
          /value="(?<value>\d*)" selected/u.exec(groups?.options ?? "")?.groups?.value ?? "",
        ],
      );
      const given = new Map([...chosen, ...choices]);
      const response = await app.post("/import/run", [...given]);
      expect(response.status).toBe(303);
      return settled();
    },
  };
}

interface Added {
  readonly title: string;
  readonly provider_id: string;
  readonly monitor: number;
  readonly path: string | null;
  readonly quality: string | null;
  readonly release_group: string | null;
}

function moviesIn({ db }: LibraryApp): Added[] {
  return db
    .query<Added, []>(
      `SELECT i.title, i.provider_id, i.monitor, m.path, m.quality, m.release_group
       FROM items i LEFT JOIN media_files m ON m.item_id = i.id WHERE i.module = 'movies' ORDER BY i.provider_id`,
    )
    .all();
}

const HEAT: RadarrMovie = {
  tmdbId: 1,
  title: "Heat",
  path: "/movies/Heat (1995)",
  profile: 6,
  file: ["/movies/Heat (1995)/heat.mkv", "Bluray-1080p", "GRP"],
};
const HEAT_FILE = "Heat (1995)/heat.mkv";

describe("connecting to Radarr", () => {
  test("says what is wrong and keeps the address, not the key", async () => {
    const { app, radarr, connect } = await start([]);
    const cases = [
      { address: "not an address", key: RADARR_KEY, says: "Enter the address like http://radarr:7878." },
      { address: radarr.address, key: "", says: "Enter the API key as the app shows it." },
      { address: radarr.address, key: "wrong-key", says: "Radarr did not accept the API key." },
      { address: "http://127.0.0.1:1", key: "secret-key", says: "Radarr could not be reached at that address." },
    ];
    for (const { address, key, says } of cases) {
      // eslint-disable-next-line no-await-in-loop -- one import at a time
      const response = await connect(address, key);
      // eslint-disable-next-line no-await-in-loop -- as above
      const html = await response.text();
      expect(response.status).toBe(400);
      expect(html).toContain(says);
      expect(html).toContain(`value="${address}"`);
      expect(key !== "" && html.includes(key)).toBe(false);
    }
    const { html } = await app.get("/import");
    expect(html).toContain("Connect to Radarr");
  });

  test("refuses another app and does not follow a redirect", async () => {
    const { radarr, connect } = await start([]);
    radarr.appName = "Sonarr";
    const other = await connect();
    expect(await other.text()).toContain("The answer from that address is not Radarr");
    const elsewhere = startRadarr();
    cleanups.push(elsewhere.stop);
    radarr.redirect = elsewhere.address;
    const led = await connect();
    expect(await led.text()).toContain("The address leads to another one.");
    expect(elsewhere.asked).toEqual([]);
  });

  test("shows when the library cannot be read, and can try again", async () => {
    const { radarr, preview } = await start([HEAT], [HEAT_FILE]);
    radarr.broken = true;
    expect(await preview()).toContain("Radarr answered with HTTP 500.");
    radarr.broken = false;
    expect(await preview()).toContain("What Radarr has");
  });

  test("is not offered without the Movies module", async () => {
    const app = await bootLibraryApp({ modules: ["tv"] });
    cleanups.push(app.close);
    const { status } = await app.get("/import");
    const { html } = await app.get("/scan");
    expect(status).toBe(404);
    expect(html).not.toContain("/import");
    expect(html).not.toContain("Radarr");
  });

  test("is linked from the scan page", async () => {
    const { app } = await start([]);
    const { html } = await app.get("/scan");
    expect(html).toContain("Coming from Radarr?");
    expect(html).toContain('href="/import"');
  });
});

describe("importing from Radarr", () => {
  test("shows a preview and adds nothing before it is asked to", async () => {
    const { app, preview } = await start([HEAT], [HEAT_FILE]);
    const html = await preview();
    expect(html).toContain("Import 1 title");
    expect(html).toContain("Best films");
    expect(moviesIn(app)).toEqual([]);
  });

  test("takes a movie with its file, quality, group, profile and monitoring", async () => {
    const { app, radarr, root, preview, run } = await start(
      [HEAT, { ...HEAT, tmdbId: 2, title: "Dune", monitored: false, path: "/movies/Dune", file: undefined }],
      [HEAT_FILE],
    );
    const { id: chosen } = app.releases.createQualityProfile({
      name: "Small",
      mediaType: "movies",
      qualities: [{ resolution: "720p", source: "HDTV" }],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
    });
    const html = await preview();
    expect(html).not.toContain(`value="${String(chosen)}" selected`);
    const report = await run(["profile0", String(chosen)]);
    expect(report).toContain("Imported from Radarr");
    const file = path.join(root, HEAT_FILE);
    expect(moviesIn(app)).toMatchObject([
      { provider_id: "1", monitor: 1, path: file, quality: "1080p BluRay", release_group: "GRP" },
      { provider_id: "2", monitor: 0, path: null },
    ]);
    expect(await Bun.file(file).text()).toBe("video");
    const itemId = app.library.findItemByProvider("tmdb", "1")?.id ?? 0;
    expect(report).toContain(`href="/movies/${String(itemId)}"`);
    expect(app.releases.findItemQualityProfile(itemId)?.id).toBe(chosen);
    expect(radarr.changes).toEqual([]);
  });

  test("leaves out a movie whose file is not there", async () => {
    const { app, root, preview, run } = await start([HEAT], ["Other/other.mkv"]);
    const html = await preview();
    expect(html).toContain(`Its file is not at ${path.join(root, HEAT_FILE)}.`);
    expect(html).not.toContain("Import 1 title");
    await run();
    expect(moviesIn(app)).toEqual([]);
  });

  test("leaves out an old folder, or takes another one for it", async () => {
    const { app, folderId, preview, run, settled } = await start([HEAT], [HEAT_FILE]);
    const { folderId: other } = scanInApp(app, "movies", { "Else/else.mkv": "video" });
    const html = await preview();
    // The folder that has the files is chosen by itself.
    const folders = /name="root0"(?<options>.*?)<\/select>/su.exec(html)?.groups?.options ?? "";
    expect(folders).toContain(`value="${String(folderId)}" selected`);
    await app.post("/import/check", [["root0", ""]]);
    const without = await settled();
    expect(without).toContain("Its folder /movies is left out.");
    await run(["root0", String(other)]);
    expect(moviesIn(app)).toEqual([]);
  });

  test("ignores a folder of another library", async () => {
    const { app, preview, run } = await start([HEAT], [HEAT_FILE]);
    const { folderId } = scanInApp(app, "tv", { [HEAT_FILE]: "video" });
    await preview();
    expect(await run(["root0", String(folderId)])).toContain("is left out.");
    expect(moviesIn(app)).toEqual([]);
  });

  test("finds everything there the second time", async () => {
    const { app, preview, run } = await start([HEAT], [HEAT_FILE]);
    await preview();
    await run();
    const before = moviesIn(app);
    const html = await preview();
    expect(html).toContain("There already");
    expect(html).not.toContain("Import 1 title");
    await run();
    expect(moviesIn(app)).toEqual(before);
  });

  test("gives a movie without a file the one Radarr has", async () => {
    const { app, preview, run } = await start([HEAT], [HEAT_FILE]);
    const itemId = app.addMovie("Heat", null, false);
    app.db.run("UPDATE items SET provider_id = '1' WHERE id = ?", [itemId]);
    expect(await preview()).toContain("Add file");
    await run();
    expect(moviesIn(app)).toMatchObject([{ provider_id: "1", monitor: 0, quality: "1080p BluRay" }]);
  });

  test("shows names as text", async () => {
    const { preview } = await start([{ ...HEAT, title: "<b>Heat</b>" }], [HEAT_FILE]);
    const html = await preview();
    expect(html).toContain("&lt;b&gt;Heat&lt;/b&gt;");
    expect(html).not.toContain("<b>Heat</b>");
  });

  test("keeps no key, and forgets the preview when asked", async () => {
    const { app, preview, run, connect } = await start([HEAT], [HEAT_FILE]);
    expect(await preview()).not.toContain(RADARR_KEY);
    await run();
    expect(new TextDecoder("latin1").decode(app.db.serialize())).not.toContain(RADARR_KEY);
    await connect();
    await app.post("/import/clear");
    await app.post("/import/clear");
    const gone = await app.post("/import/run", [["root0", "1"]]);
    expect(gone.status).toBe(303);
  });
});
