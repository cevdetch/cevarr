import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAlbumImporter } from "../../src/core/import/audio/album";
import { planRename, renameTitle } from "../../src/core/library/rename";
import { changedFolders } from "../../src/core/media-servers/paths";
import { createMusicRepository } from "../../src/core/music/repository";
import { flac } from "../fixtures/audio";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { edition, fakeMusicBrainz, track as mbTrack, releaseGroup } from "../fixtures/music";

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
  /** Writes an audio file and optionally links it to a track. */
  readonly audio: (
    item: number,
    file: string,
    options?: { readonly trackId?: number; readonly content?: Uint8Array | string; readonly sourceDownloadId?: number },
  ) => number;
  /** Adds an edition track to an album and returns its row id. */
  readonly addTrack: (
    item: number,
    details: { readonly disc?: number; readonly position: number; readonly title: string },
  ) => number;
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
  for (const module of ["movies", "tv", "music"] as const) {
    mkdirSync(root(module));
    app.library.addRootFolder(module, root(module));
  }
  const put = (module: string, name: string, content: Uint8Array | string = name): string => {
    const full = path.join(root(module), name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    return full;
  };
  return {
    ...app,
    root,
    put,
    video: (item, name, { module = "movies", episodes = [] } = {}): number =>
      app.addFile(item, name, { path: put(module, name), episodes }),
    audio: (item, name, { trackId, content = name, sourceDownloadId } = {}): number => {
      const full = put("music", name, content);
      const id = app.insert("media_files", {
        item_id: item,
        path: full,
        relative_path: name,
        size: statSync(full).size,
        quality: "FLAC 16bit",
        source_download_id: sourceDownloadId ?? null,
        imported_at: "2020-01-05",
      });
      if (trackId !== undefined) {
        app.insert("track_files", { media_file_id: id, track_id: trackId });
      }
      return id;
    },
    addTrack: (item, { disc = 1, position, title }): number =>
      app.insert("album_tracks", {
        item_id: item,
        disc,
        position,
        title,
        artist_credit: "Artist",
        length_ms: 180_000,
        recording_id: `rec-${String(item)}-${String(disc)}-${String(position)}`,
        track_id: `trk-${String(item)}-${String(disc)}-${String(position)}`,
      }),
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

  test("libraries without videos or music do not offer it yet", async () => {
    const app = await boot(["books"]);
    const author = app.insert("authors", {
      provider: "openlibrary",
      provider_id: "OL1A",
      name: "Frank Herbert",
      created_at: "2020-01-05",
    });
    const book = app.insert("books", {
      author_id: author,
      provider: "openlibrary",
      provider_id: "OL1W",
      title: "Dune",
      language: "en",
      created_at: "2020-01-05",
    });
    const ebook = app.insert("items", {
      module: "ebooks",
      type: "ebook",
      title: "Dune",
      sort_title: "dune",
      year: 1965,
      overview: "",
      provider: "openlibrary",
      provider_id: "OL1W",
      folder_path: "",
      status: "missing",
      monitor: 1,
      created_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.insert("book_items", { book_id: book, item_id: ebook, format: "ebook" });

    const list = await app.get("/books");
    const { status } = await app.get(`/ebooks/${String(ebook)}/rename`);

    expect(list.html).not.toContain("rename-selected");
    expect(status).toBe(404);
  });
});

describe("an album", () => {
  test("matches what a new import names tracks, including yearless and multi-disc albums", async () => {
    const app = await boot(["music"]);
    const music = createMusicRepository(app.db);
    const tracks = [
      mbTrack(1, "Intro", { disc: 1, artistCredit: "Artist" }),
      mbTrack(1, "Finale", { disc: 2, artistCredit: "Artist" }),
    ];
    const twoDisc = edition("two-disc", tracks, {
      title: "Double",
      artistCredit: "Artist",
      media: [
        { position: 1, format: "CD", trackCount: 1 },
        { position: 2, format: "CD", trackCount: 1 },
      ],
    });
    const album = app.addAlbum("Double", "2020-01-05");
    app.db.run("UPDATE albums SET edition_id = 'two-disc', edition_label = '2xCD' WHERE item_id = ?", [album]);
    const t1 = app.addTrack(album, { disc: 1, position: 1, title: "Intro" });
    const t2 = app.addTrack(album, { disc: 2, position: 1, title: "Finale" });
    const sourceDir = path.join(app.root("music"), "..", "download-double");
    mkdirSync(sourceDir, { recursive: true });
    const f1 = flac({
      seconds: 201,
      comments: ["TITLE=Intro", "ARTIST=Artist", "ALBUM=Double", "TRACKNUMBER=1", "DISCNUMBER=1"],
    });
    const f2 = flac({
      seconds: 201,
      comments: ["TITLE=Finale", "ARTIST=Artist", "ALBUM=Double", "TRACKNUMBER=1", "DISCNUMBER=2"],
    });
    writeFileSync(path.join(sourceDir, "d1.flac"), f1);
    writeFileSync(path.join(sourceDir, "d2.flac"), f2);
    app.audio(album, "old/CD 1/01.flac", { trackId: t1 });
    app.audio(album, "old/CD 2/01.flac", { trackId: t2 });

    const item = app.library.findItemById(album);
    expect(item).not.toBeNull();
    if (item === null) return;
    const importer = createAlbumImporter({
      library: app.library,
      music,
      musicbrainz: fakeMusicBrainz({
        artist: { name: "Artist", sortName: "Artist" },
        groups: () => [releaseGroup(item.providerId, "Double")],
        editions: [twoDisc],
      }),
    });
    const imported = await importer.plan({
      item,
      sourcePath: sourceDir,
      rootFolder: app.root("music"),
      mode: "hardlink",
      choice: {
        editionId: "two-disc",
        tracks: new Map([
          ["d1.flac", "1-1"],
          ["d2.flac", "2-1"],
        ]),
      },
    });
    const planned = planRename(app.db, item, "{{title}}/ignored.{{ext}}");

    expect(planned.parts[0]?.files.map(({ to }) => path.relative(app.root("music"), to)).toSorted()).toEqual(
      imported.placements.map(({ relativePath }) => relativePath).toSorted(),
    );

    app.db.run("UPDATE items SET year = NULL WHERE id = ?", [album]);
    const yearless = app.library.findItemById(album);
    expect(yearless).not.toBeNull();
    if (yearless === null) return;
    expect(
      planRename(app.db, yearless, null).parts[0]?.files.map(({ to }) => path.relative(app.root("music"), to)),
    ).toEqual(["Artist/Double/1-01 - Intro.flac", "Artist/Double/2-01 - Finale.flac"]);
  });

  test("renames album folders, disc subfolders, companions and lyrics, leaves contents intact, warns, emits media.moved and undoes", async () => {
    const app = await boot(["music"]);
    const album = app.addAlbum("Violator", "2020-01-05");
    const page = `/music/${String(album)}/rename`;
    const t1 = app.addTrack(album, { disc: 1, position: 1, title: "World in My Eyes" });
    const t2 = app.addTrack(album, { disc: 2, position: 1, title: "Halo" });
    const bytes1 = flac({ comments: ["TITLE=Original Tag", "ARTIST=Artist", "ALBUM=Violator", "TRACKNUMBER=1"] });
    const bytes2 = flac({
      comments: ["TITLE=Original Tag 2", "ARTIST=Artist", "ALBUM=Violator", "TRACKNUMBER=1", "DISCNUMBER=2"],
    });
    app.audio(album, "unsorted/CD 1 - Bonus/01.flac", { trackId: t1, content: bytes1 });
    app.audio(album, "unsorted/Disc 2 (Live)/01.flac", { trackId: t2, content: bytes2 });
    app.put("music", "unsorted/CD 1 - Bonus/01.lrc");
    app.put("music", "unsorted/Disc 2 (Live)/01.lrc");
    app.put("music", "unsorted/cover.jpg");
    app.put("music", "unsorted/booklet.pdf");
    app.put("music", "unsorted/album.nfo");
    const seed = path.join(app.root("music"), "..", "seed-01.flac");
    linkSync(path.join(app.root("music"), "unsorted/CD 1 - Bonus/01.flac"), seed);

    const detail = await app.get(`/music/${String(album)}`);
    expect(detail.html).toContain(`/music/${String(album)}/rename`);

    const preview = await app.get(page);
    expect(preview.html).toContain("play counts");
    expect(preview.html).toContain("Artist/Violator (2020)/1-01 - World in My Eyes.flac");
    expect(preview.html).toContain("Artist/Violator (2020)/2-01 - Halo.flac");
    expect(preview.html).toContain("unsorted/cover.jpg");
    expect(preview.html).toContain("unsorted/booklet.pdf");
    expect(preview.html).toContain("unsorted/album.nfo");
    expect(app.has("music", "unsorted/CD 1 - Bonus/01.flac")).toBe(true);

    const response = await confirm(app, page);
    expect(said(response)).toContain('Renamed 7 files of "Violator".');
    const targetFolder = "Artist/Violator (2020)";
    const moved = [
      `${targetFolder}/1-01 - World in My Eyes.flac`,
      `${targetFolder}/1-01 - World in My Eyes.lrc`,
      `${targetFolder}/2-01 - Halo.flac`,
      `${targetFolder}/2-01 - Halo.lrc`,
      `${targetFolder}/cover.jpg`,
      `${targetFolder}/booklet.pdf`,
      `${targetFolder}/album.nfo`,
    ];
    expect(moved.filter((name) => !app.has("music", name))).toEqual([]);
    expect(app.has("music", "unsorted")).toBe(false);
    expect(app.listed(album)).toEqual([
      `${targetFolder}/1-01 - World in My Eyes.flac`,
      `${targetFolder}/2-01 - Halo.flac`,
    ]);
    // Tags and contents stay byte-identical and hardlink inode survives.
    const movedTrack1 = path.join(app.root("music"), `${targetFolder}/1-01 - World in My Eyes.flac`);
    expect(readFileSync(movedTrack1).equals(bytes1)).toBe(true);
    expect(statSync(movedTrack1).ino).toBe(statSync(seed).ino);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain('The files of "Violator" have their former names again.');
    expect(app.has("music", "unsorted/CD 1 - Bonus/01.flac")).toBe(true);
    expect(app.has("music", "unsorted/CD 1 - Bonus/01.lrc")).toBe(true);
    expect(app.has("music", "unsorted/Disc 2 (Live)/01.flac")).toBe(true);
    expect(app.has("music", "unsorted/Disc 2 (Live)/01.lrc")).toBe(true);
    expect(app.has("music", "unsorted/cover.jpg")).toBe(true);
    expect(app.has("music", "unsorted/booklet.pdf")).toBe(true);
    expect(app.has("music", "unsorted/album.nfo")).toBe(true);
    expect(app.has("music", targetFolder)).toBe(false);

    // Media servers receive old and new folders together in one media.moved event.
    const item = app.library.findItemById(album);
    expect(item).not.toBeNull();
    if (item === null) return;
    const events: { from: string; to: string }[][] = [];
    renameTitle(
      {
        db: app.db,
        publish: (event, payload) => {
          if (event === "media.moved" && "files" in payload) {
            events.push([...payload.files]);
          }
        },
      },
      planRename(app.db, item, null),
    );
    const paths = events.flat().flatMap(({ from, to }) => [from, to]);
    const serverLibrary = { id: "1", name: "Music", folders: [app.root("music")] };
    const scanned = changedFolders(serverLibrary, [serverLibrary], paths);
    expect(scanned).toContain(path.join(app.root("music"), "unsorted/CD 1 - Bonus"));
    expect(scanned).toContain(path.join(app.root("music"), "unsorted"));
    expect(scanned).toContain(path.join(app.root("music"), targetFolder));
  });

  test("bulk rename on /music previews, renames and undoes selected albums", async () => {
    const app = await boot(["music"]);
    const first = app.addAlbum("First", "2020-01-05");
    const second = app.addAlbum("Second", "2020-01-05");
    const right = app.addAlbum("Right", "2020-01-05");
    app.audio(first, "first.flac", { trackId: app.addTrack(first, { position: 1, title: "One" }) });
    app.audio(second, "second.flac", { trackId: app.addTrack(second, { position: 1, title: "Two" }) });
    app.audio(right, "Artist/Right (2020)/01 - Three.flac", {
      trackId: app.addTrack(right, { position: 1, title: "Three" }),
    });

    const list = await app.get("/music");
    expect(list.html).toContain('formaction="/music/rename-selected"');

    const preview = await app.post("/music/rename-selected", [
      ["ids", String(first)],
      ["ids", String(second)],
      ["ids", String(right)],
      ["filter", "all"],
    ]);
    const html = await preview.text();
    expect(html).toContain("2 files of 2 albums");
    expect(html).not.toContain("Artist/Right (2020)");

    const response = await app.post("/music/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
      ["filter", "all"],
    ]);
    expect(said(response)).toContain("Renamed 2 files of 2 albums.");
    expect(app.listed(first)).toEqual(["Artist/First (2020)/01 - One.flac"]);
    expect(app.listed(second)).toEqual(["Artist/Second (2020)/01 - Two.flac"]);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain("The files of 2 albums have their former names again.");
    expect([app.listed(first), app.listed(second)]).toEqual([["first.flac"], ["second.flac"]]);
  });

  test("keeps unlinked album files and shared artist folders intact without stealing sibling audio", async () => {
    const app = await boot(["music"]);
    const unlinked = app.addAlbum("Unsplit", "2020-01-05");
    app.audio(unlinked, "unsplit.flac");
    const unlinkedPage = await app.get(`/music/${String(unlinked)}/rename`);
    expect(unlinkedPage.html).toContain("It is not linked to a track.");
    expect(unlinkedPage.html).toContain("There is nothing to rename.");

    const first = app.addAlbum("Alpha", "2020-01-05");
    const other = app.addAlbum("Beta", "2020-01-05");
    app.audio(first, "shared/01.flac", { trackId: app.addTrack(first, { position: 1, title: "Song" }) });
    app.audio(first, "shared/01.mp3");
    app.audio(other, "shared/other.flac");
    app.put("music", "shared/01.lrc");
    app.put("music", "shared/notes.txt");

    await confirm(app, `/music/${String(first)}/rename`);

    expect(app.has("music", "Artist/Alpha (2020)/01 - Song.flac")).toBe(true);
    expect(app.has("music", "Artist/Alpha (2020)/01 - Song.lrc")).toBe(true);
    expect(app.has("music", "shared/01.mp3")).toBe(true);
    expect(app.has("music", "shared/other.flac")).toBe(true);
    expect(app.has("music", "shared/notes.txt")).toBe(true);
  });

  test("refuses in-place torrents and leaves the whole album untouched, while allowing hardlinks", async () => {
    const app = await boot(["music"]);
    const clientId = app.insert("download_clients", {
      name: "qbt",
      type: "qbittorrent",
      base_url: "http://localhost",
      username: "",
      password: "",
      category_map: "{}",
      path_mapping: "[]",
      enabled: 1,
      created_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    const inPlace = app.addAlbum("Seeding", "2020-01-05");
    const t1 = app.addTrack(inPlace, { position: 1, title: "One" });
    const t2 = app.addTrack(inPlace, { position: 2, title: "Two" });
    const path1 = path.join(app.root("music"), "seed/01.flac");
    const dl = app.insert("downloads", {
      item_id: inPlace,
      download_client_id: clientId,
      client_id: "hash-1",
      release_title: "Seeding FLAC",
      status: "imported",
      imported_from: JSON.stringify([path1]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.audio(inPlace, "seed/01.flac", { trackId: t1, sourceDownloadId: dl });
    app.audio(inPlace, "seed/02.flac", { trackId: t2 });

    const refused = await app.get(`/music/${String(inPlace)}/rename`);
    expect(refused.html).toContain("download file itself");
    expect(refused.html).toContain("There is nothing to rename.");
    expect(app.listed(inPlace)).toEqual(["seed/01.flac", "seed/02.flac"]);

    // Directory path inside imported_from is also refused as in-place.
    const inDir = app.addAlbum("InFolder", "2020-01-05");
    const dt1 = app.addTrack(inDir, { position: 1, title: "One" });
    const seedDir = path.join(app.root("music"), "dir-seed");
    const dlDir = app.insert("downloads", {
      item_id: inDir,
      download_client_id: clientId,
      client_id: "hash-dir",
      release_title: "InFolder FLAC",
      status: "imported",
      imported_from: JSON.stringify([seedDir]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.audio(inDir, "dir-seed/01.flac", { trackId: dt1, sourceDownloadId: dlDir });
    const dirRefused = await app.get(`/music/${String(inDir)}/rename`);
    expect(dirRefused.html).toContain("download file itself");
    expect(dirRefused.html).toContain("There is nothing to rename.");

    // Cross-item in-place download (download belongs to another item, source_download_id is NULL).
    const otherAlbum = app.addAlbum("PackOwner", "2020-01-05");
    const crossItem = app.addAlbum("CrossItem", "2020-01-05");
    const ct1 = app.addTrack(crossItem, { position: 1, title: "One" });
    const crossPath = path.join(app.root("music"), "cross-seed/01.flac");
    app.insert("downloads", {
      item_id: otherAlbum,
      download_client_id: clientId,
      client_id: "hash-cross",
      release_title: "Pack FLAC",
      status: "imported",
      imported_from: JSON.stringify([crossPath]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.audio(crossItem, "cross-seed/01.flac", { trackId: ct1 });
    const crossRefused = await app.get(`/music/${String(crossItem)}/rename`);
    expect(crossRefused.html).toContain("download file itself");
    expect(crossRefused.html).toContain("There is nothing to rename.");
    expect(app.listed(crossItem)).toEqual(["cross-seed/01.flac"]);

    // Hardlinked download (nlink === 2) is safe to rename.
    const linked = app.addAlbum("Hardlinked", "2020-01-05");
    const lt1 = app.addTrack(linked, { position: 1, title: "One" });
    const downloadCopy = path.join(app.root("music"), "..", "dl-hardlink.flac");
    const dl2 = app.insert("downloads", {
      item_id: linked,
      download_client_id: clientId,
      client_id: "hash-2",
      release_title: "Hardlinked FLAC",
      status: "imported",
      imported_from: JSON.stringify([downloadCopy]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.audio(linked, "hl/01.flac", { trackId: lt1, sourceDownloadId: dl2 });
    linkSync(path.join(app.root("music"), "hl/01.flac"), downloadCopy);

    const response = await confirm(app, `/music/${String(linked)}/rename`);
    expect(said(response)).toContain('Renamed 1 file of "Hardlinked".');
    expect(app.listed(linked)).toEqual(["Artist/Hardlinked (2020)/01 - One.flac"]);
    expect(existsSync(downloadCopy)).toBe(true);
  });

  test("stops the whole album when one track name is taken or a file changes after preview", async () => {
    const app = await boot(["music"]);
    const taken = app.addAlbum("Collision", "2020-01-05");
    app.audio(taken, "old/01.flac", { trackId: app.addTrack(taken, { position: 1, title: "One" }) });
    app.audio(taken, "old/02.flac", { trackId: app.addTrack(taken, { position: 2, title: "Two" }) });
    app.put("music", "Artist/Collision (2020)/02 - Two.flac");

    const collision = await app.get(`/music/${String(taken)}/rename`);
    expect(collision.html).toContain("02 - Two.flac is there already.");
    expect(collision.html).toContain("There is nothing to rename.");
    expect(app.listed(taken)).toEqual(["old/01.flac", "old/02.flac"]);

    // Companion collision across disc subfolders stops the whole album.
    const twinCover = app.addAlbum("TwinCover", "2020-01-05");
    app.audio(twinCover, "twins/CD 1/01.flac", {
      trackId: app.addTrack(twinCover, { disc: 1, position: 1, title: "A" }),
    });
    app.audio(twinCover, "twins/CD 2/01.flac", {
      trackId: app.addTrack(twinCover, { disc: 2, position: 1, title: "B" }),
    });
    app.put("music", "twins/CD 1/cover.jpg");
    app.put("music", "twins/CD 2/cover.jpg");
    const twinCoverPage = await app.get(`/music/${String(twinCover)}/rename`);
    expect(twinCoverPage.html).toContain("both become cover.jpg.");
    expect(twinCoverPage.html).toContain("There is nothing to rename.");
    expect(app.listed(twinCover)).toEqual(["twins/CD 1/01.flac", "twins/CD 2/01.flac"]);

    // Existing destination companion stops the whole album.
    const existingCover = app.addAlbum("TakenCover", "2020-01-05");
    app.audio(existingCover, "old-cover/01.flac", {
      trackId: app.addTrack(existingCover, { position: 1, title: "A" }),
    });
    app.put("music", "old-cover/cover.jpg");
    app.put("music", "Artist/TakenCover (2020)/cover.jpg");
    const existingCoverPage = await app.get(`/music/${String(existingCover)}/rename`);
    expect(existingCoverPage.html).toContain("cover.jpg is there already.");
    expect(existingCoverPage.html).toContain("There is nothing to rename.");
    expect(app.listed(existingCover)).toEqual(["old-cover/01.flac"]);

    const changed = app.addAlbum("Edited", "2020-01-05");
    const page = `/music/${String(changed)}/rename`;
    app.audio(changed, "edited/01.flac", { trackId: app.addTrack(changed, { position: 1, title: "One" }) });
    const preview = await app.get(page);
    const full = path.join(app.root("music"), "edited/01.flac");
    writeFileSync(full, "changed-bytes");
    const later = new Date(Date.now() + 10_000);
    utimesSync(full, later, later);

    const response = await app.post(page, [["listing", hidden(preview.html, "listing")]]);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("Check the list and confirm again.");
    expect(app.listed(changed)).toEqual(["edited/01.flac"]);
  });
});
