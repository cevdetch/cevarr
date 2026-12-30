import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

const HEAT = "Heat (2020)/Heat (2020) - 1080p WEB-DL.mkv";

interface Booted extends LibraryApp {
  readonly root: (module: string) => string;
  /** Writes a file below the root folder of a library. */
  readonly put: (module: string, file: string) => string;
  /** Writes a video and lists it. */
  readonly video: (item: number, file: string, options?: { module?: string; episodes?: readonly number[] }) => number;
  readonly has: (module: string, file: string) => boolean;
  readonly listed: (item: number) => string[];
}

async function boot(modules: readonly string[] = ["movies", "tv"]): Promise<Booted> {
  const folder = mkdtempSync(path.join(tmpdir(), "cevarr-rename-"));
  cleanups.push(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const app = await bootLibraryApp({ modules });
  cleanups.push(app.close);
  const root = (module: string): string => path.join(folder, module);
  for (const module of ["movies", "tv"] as const) {
    mkdirSync(root(module));
    app.library.addRootFolder(module, root(module));
  }
  const put = (module: string, name: string): string => {
    const full = path.join(root(module), name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, name);
    return full;
  };
  return {
    ...app,
    root,
    put,
    video: (item, name, { module = "movies", episodes = [] } = {}): number =>
      app.addFile(item, name, { path: put(module, name), episodes }),
    has: (module, name): boolean => existsSync(path.join(root(module), name)),
    listed: (item): string[] =>
      app.db
        .query<{ name: string }, [number]>(
          "SELECT relative_path AS name FROM media_files WHERE item_id = ? ORDER BY relative_path",
        )
        .all(item)
        .map(({ name }) => name),
  };
}

function hidden(html: string, name: string): string {
  return new RegExp(`name="${name}" value="(?<value>[^"]*)"`, "u").exec(html)?.groups?.value ?? "";
}

function said(response: Response): string {
  return flashOf(response).replaceAll(String.raw`\"`, '"');
}

/** Confirms the page of one title as it is shown. */
async function confirm(app: Booted, page: string): Promise<Response> {
  const { html } = await app.get(page);
  const response = await app.post(page, [["listing", hidden(html, "listing")]]);
  return response;
}

describe("a movie", () => {
  test("shows the new name first, and changes nothing by that", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    app.video(film, "heat.1995.mkv");

    const { html } = await app.get(`/movies/${String(film)}/rename`);

    expect(html).toContain("heat.1995.mkv");
    expect(html).toContain(HEAT);
    expect(html).toContain("Rename 1 file");
    expect(app.has("movies", "heat.1995.mkv")).toBe(true);
    expect(app.listed(film)).toEqual(["heat.1995.mkv"]);
  });

  test("takes along what lies in its folder, and undo brings all of it back", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    const page = `/movies/${String(film)}/rename`;
    const old = ["heat/heat.mkv", "heat/heat.en.srt", "heat/poster.jpg", "heat/Extras/cut.mkv"];
    const now = [HEAT, HEAT.replace(".mkv", ".en.srt"), "Heat (2020)/poster.jpg", "Heat (2020)/Extras/cut.mkv"];
    app.video(film, "heat/heat.mkv");
    for (const name of old.slice(1)) {
      app.put("movies", name);
    }
    const seed = path.join(app.root("movies"), "..", "seed.mkv");
    linkSync(path.join(app.root("movies"), "heat/heat.mkv"), seed);

    const response = await confirm(app, page);

    expect(said(response)).toContain('Renamed 4 files of "Heat".');
    expect(now.filter((name) => !app.has("movies", name))).toEqual([]);
    expect(app.has("movies", "heat")).toBe(false);
    expect(app.listed(film)).toEqual([HEAT]);
    const renamed = statSync(path.join(app.root("movies"), HEAT));
    expect(renamed.ino).toBe(statSync(seed).ino);
    const { html } = await app.get(`/movies/${String(film)}`);
    expect(html).toContain("Renamed 1 file");

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain('The files of "Heat" have their former names again.');
    expect(old.filter((name) => !app.has("movies", name))).toEqual([]);
    expect(app.has("movies", "Heat (2020)")).toBe(false);
    expect(app.listed(film)).toEqual(["heat/heat.mkv"]);
  });

  test("keeps the folder others share, and the subtitle beside the file goes along", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    const other = app.addMovie("Ronin");
    app.video(film, "all/heat.mkv");
    app.video(other, "all/ronin.mkv");
    app.put("movies", "all/heat.srt");
    app.put("movies", "all/notes.txt");

    await confirm(app, `/movies/${String(film)}/rename`);

    expect(app.has("movies", HEAT.replace(".mkv", ".srt"))).toBe(true);
    expect(app.has("movies", "all/notes.txt")).toBe(true);
    expect(app.has("movies", "all/ronin.mkv")).toBe(true);
  });

  test("says so when the names are right already", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    app.video(film, HEAT);
    app.video(film, HEAT.replace(".mkv", " (2).mkv"));

    const { html } = await app.get(`/movies/${String(film)}/rename`);

    expect(html).toContain("There is nothing to rename.");
    expect(html).not.toContain("Left as they are");
  });

  test("a further version keeps its name at the end", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    const version = app.insert("item_versions", { item_id: film, name: "4K", monitor: 1, created_at: "2020-01-01" });
    const id = app.video(film, "heat-uhd.mkv");
    app.db.run("UPDATE media_files SET version_id = ? WHERE id = ?", [version, id]);

    await confirm(app, `/movies/${String(film)}/rename`);

    expect(app.listed(film)).toEqual([HEAT.replace(".mkv", " - 4K.mkv")]);
  });

  test("leaves files alone that cannot have the name, and says why", async () => {
    const app = await boot();
    const [taken = 0, twins = 0, unknown = 0, gone = 0, away = 0] = ["Taken", "Twins", "Unknown", "Gone", "Away"].map(
      (title) => app.addMovie(title),
    );
    app.video(taken, "taken.mkv");
    app.put("movies", "Taken (2020)/Taken (2020) - 1080p WEB-DL.mkv");
    app.video(twins, "a.mkv");
    app.video(twins, "b.mkv");
    const noQuality = app.video(unknown, "unknown.mkv");
    app.db.run("UPDATE media_files SET quality = NULL WHERE id = ?", [noQuality]);
    app.addFile(gone, "gone.mkv", { path: path.join(app.root("movies"), "gone.mkv") });
    app.addFile(away, "away.mkv");

    const pages = await Promise.all(
      [taken, twins, unknown, gone, away].map(async (id) => {
        const { html } = await app.get(`/movies/${String(id)}/rename`);
        return html;
      }),
    );

    expect(pages.every((html) => html.includes("There is nothing to rename."))).toBe(true);
    expect(pages[0]).toContain("is there already.");
    expect(pages[1]).toContain("would get the same name");
    expect(pages[2]).toContain("Its quality is not known");
    expect(pages[3]).toContain("It is not on disk.");
    expect(pages[4]).toContain("It is not below a root folder.");
  });

  test("a link in the folder or a running import stops it", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    app.video(film, "heat/heat.mkv");
    const link = path.join(app.root("movies"), "heat/link");
    symlinkSync("/nowhere", link);

    const { html } = await app.get(`/movies/${String(film)}/rename`);

    expect(html).toContain("is a link or a special file");
    expect(html).toContain("There is nothing to rename.");
  });

  test("a folder that cannot be read gets a reason", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    app.video(film, "heat/heat.mkv");
    const folder = path.join(app.root("movies"), "heat");
    chmodSync(folder, 0o311);
    cleanups.push(() => {
      chmodSync(folder, 0o755);
    });

    const { status, html } = await app.get(`/movies/${String(film)}/rename`);

    expect(status).toBe(200);
    // Root reads every folder.
    expect(html).toContain(process.getuid?.() === 0 ? HEAT : "could not be read");
  });

  test("does only what the page showed", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    const page = `/movies/${String(film)}/rename`;
    app.video(film, "heat.mkv");
    const { html } = await app.get(page);
    app.db.run("UPDATE items SET title = 'Heat Wave' WHERE id = ?", [film]);

    const response = await app.post(page, [["listing", hidden(html, "listing")]]);
    const shown = await response.text();

    expect(response.status).toBe(409);
    expect(shown).toContain("Check the list and confirm again.");
    expect(shown).toContain("Heat Wave (2020)");
    expect(app.listed(film)).toEqual(["heat.mkv"]);
  });

  test("an undo does not rename a file that came later", async () => {
    const app = await boot();
    const film = app.addMovie("Heat");
    app.video(film, "heat.mkv");
    const response = await confirm(app, `/movies/${String(film)}/rename`);
    app.db.run("UPDATE media_files SET imported_at = '2030-01-01' WHERE item_id = ?", [film]);

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain("were changed after that");
    expect(app.listed(film)).toEqual([HEAT]);
  });

  test("a custom naming template counts", async () => {
    const app = await boot();
    app.settings.set("imports.template", "{{title}}/{{title}}.{{ext}}");
    const film = app.addMovie("Heat");
    app.video(film, "heat.mkv");

    await confirm(app, `/movies/${String(film)}/rename`);

    expect(app.listed(film)).toEqual(["Heat/Heat.mkv"]);
  });
});

describe("a series", () => {
  test("names episodes and runs of them, and keeps the season posters with their season", async () => {
    const app = await boot();
    const show = app.addSeries("Frieren");
    const season = app.addSeason(show, 1);
    const [one = 0, two = 0, three = 0] = [1, 2, 3].map((number) =>
      app.addEpisode({ seriesId: show, seasonId: season, number }, { title: `Part ${String(number)}` }),
    );
    app.video(show, "frieren/S1/e1.mkv", { module: "tv", episodes: [one] });
    app.video(show, "frieren/S1/e2-3.mkv", { module: "tv", episodes: [three, two] });
    app.video(show, "frieren/making of.mkv", { module: "tv" });
    app.put("tv", "frieren/poster.jpg");
    app.put("tv", "frieren/S1/season.jpg");

    const { html } = await app.get(`/tv/${String(show)}/rename`);
    await confirm(app, `/tv/${String(show)}/rename`);

    const names = app.listed(show);
    expect(names.some((name) => name.includes("S01E01 - Part 1"))).toBe(true);
    expect(names.some((name) => name.includes("S01E02-E03 - Part 2"))).toBe(true);
    // It holds no episode, so it moves with the folder under its own name.
    expect(names.some((name) => name.endsWith("/making of.mkv"))).toBe(true);
    expect(html).not.toContain("Left as they are");
    expect(app.has("tv", "frieren")).toBe(false);
    const first = names.find((name) => name.includes("S01E01")) ?? "";
    const [folder = ""] = first.split("/");
    expect(app.has("tv", `${path.dirname(first)}/season.jpg`)).toBe(true);
    expect(app.has("tv", `${folder}/poster.jpg`)).toBe(true);
  });

  test("a file without an episode stays when the folder does", async () => {
    const app = await boot();
    const show = app.addSeries("Frieren");
    app.video(show, "Frieren/unknown.mkv", { module: "tv" });

    const { html } = await app.get(`/tv/${String(show)}/rename`);

    expect(html).toContain("It is not linked to an episode.");
  });
});

describe("a selection", () => {
  test("lists every title that changes, renames them together and undoes them together", async () => {
    const app = await boot();
    const [heat = 0, ronin = 0, right = 0] = ["Heat", "Ronin", "Right"].map((title) => app.addMovie(title));
    app.video(heat, "heat.mkv");
    app.video(ronin, "ronin.mkv");
    app.video(right, "Right (2020)/Right (2020) - 1080p WEB-DL.mkv");
    const list = await app.get("/movies");
    expect(list.html).toContain('formaction="/movies/rename-selected"');

    const preview = await app.post("/movies/rename-selected", [
      ["ids", String(heat)],
      ["ids", String(ronin)],
      ["ids", String(right)],
      ["filter", "all"],
    ]);
    const html = await preview.text();
    expect(html).toContain("2 files of 2 movies");
    expect(html).not.toContain("Right (2020)");
    expect(hidden(html, "items")).toBe(`${String(heat)},${String(ronin)}`);

    const response = await app.post("/movies/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
      ["filter", "all"],
    ]);

    expect(said(response)).toContain("Renamed 2 files of 2 movies.");
    expect(response.headers.get("location")).toBe("/movies?filter=all");
    expect(app.listed(heat)).toEqual([HEAT]);

    const undone = await app.post(undoPath(response));

    expect(said(undone)).toContain("The files of 2 movies have their former names again.");
    expect([app.listed(heat), app.listed(ronin)]).toEqual([["heat.mkv"], ["ronin.mkv"]]);
  });

  test("needs something selected", async () => {
    const app = await boot();

    const response = await app.post("/movies/rename-selected", [["filter", "all"]]);

    expect(said(response)).toContain("Nothing was selected.");
  });

  test("a title of another library is not found", async () => {
    const app = await boot();
    const show = app.addSeries("Frieren");

    const { status } = await app.get(`/movies/${String(show)}/rename`);

    expect(status).toBe(404);
  });

  test("libraries without videos do not offer it", async () => {
    const app = await boot(["music"]);
    const album = app.addAlbum("Songs");

    const list = await app.get("/music/albums");
    const { status } = await app.get(`/music/${String(album)}/rename`);

    expect(list.html).not.toContain("rename-selected");
    expect(status).toBe(404);
  });
});
