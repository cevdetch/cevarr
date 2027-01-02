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
import { assertRenames } from "../../src/core/library/move-files";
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
  readonly put: (module: string, file: string, content?: Uint8Array | string) => string;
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
  /** Adds a book with one or both format items. */
  readonly addBook: (details: {
    readonly title: string;
    readonly author?: string;
    readonly year?: number | null;
    readonly series?: { readonly name: string; readonly position: string } | null;
    readonly formats?: readonly ("ebook" | "audiobook")[];
  }) => { readonly bookId: number; readonly items: Readonly<Partial<Record<"ebook" | "audiobook", number>>> };
  /** Writes a book file below the root folder of its format module and lists it. */
  readonly bookFile: (
    item: number,
    name: string,
    options?: {
      readonly module?: "ebooks" | "audiobooks";
      readonly content?: Uint8Array | string;
      readonly sourceDownloadId?: number;
      readonly rootModule?: "ebooks" | "audiobooks";
    },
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
  for (const module of ["movies", "tv", "music", "ebooks", "audiobooks"] as const) {
    mkdirSync(root(module));
    app.library.addRootFolder(module, root(module));
  }
  let bookSeq = 0;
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
    addBook: ({ title, author = "Frank Herbert", year = 1965, series = null, formats = ["ebook"] }) => {
      bookSeq += 1;
      const authorRow = app.db.query<{ id: number }, [string]>("SELECT id FROM authors WHERE name = ?").get(author);
      const authorId =
        authorRow?.id ??
        app.insert("authors", {
          provider: "openlibrary",
          provider_id: `OL${String(bookSeq)}A`,
          name: author,
          created_at: "2020-01-05",
        });
      const providerId = `OL${String(bookSeq)}W`;
      const bookId = app.insert("books", {
        author_id: authorId,
        provider: "openlibrary",
        provider_id: providerId,
        title,
        author_credit: author,
        authors: JSON.stringify([{ name: author, key: `OL${String(bookSeq)}A` }]),
        language: "en",
        first_published: year,
        series_name: series?.name ?? null,
        series_position: series?.position ?? null,
        created_at: "2020-01-05",
      });
      const items: Partial<Record<"ebook" | "audiobook", number>> = {};
      for (const format of formats) {
        const module = format === "ebook" ? "ebooks" : "audiobooks";
        const itemId = app.insert("items", {
          module,
          type: format,
          title,
          sort_title: title.toLowerCase(),
          year,
          overview: "",
          provider: "book",
          provider_id: `${String(bookId)}:${format}`,
          folder_path: "",
          status: "missing",
          monitor: 1,
          created_at: "2020-01-05",
          updated_at: "2020-01-05",
        });
        app.insert("book_items", { book_id: bookId, item_id: itemId, format });
        items[format] = itemId;
      }
      return { bookId, items };
    },
    bookFile: (
      item,
      name,
      { module = "ebooks", content = name, sourceDownloadId, rootModule = module } = {},
    ): number => {
      const full = put(rootModule, name, content);
      return app.insert("media_files", {
        item_id: item,
        path: full,
        relative_path: name,
        size: statSync(full).size,
        quality: module === "ebooks" ? "EPUB Ebook" : "MP3 Audiobook",
        source_download_id: sourceDownloadId ?? null,
        imported_at: "2020-01-05",
      });
    },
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

  test("an unreadable old download folder returns 200 with a reason instead of 500", async () => {
    const app = await boot();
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
    const blockedDir = path.join(app.root("movies"), "..", "unreadable-dl");
    mkdirSync(blockedDir, { recursive: true });
    const oldDownload = path.join(blockedDir, "old.mkv");
    writeFileSync(oldDownload, "seed");
    const other = app.addMovie("Other");
    app.insert("downloads", {
      item_id: other,
      download_client_id: clientId,
      client_id: "unreadable-hash",
      release_title: "Other",
      status: "imported",
      imported_from: JSON.stringify([oldDownload]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    chmodSync(blockedDir, 0o000);
    cleanups.push(() => {
      chmodSync(blockedDir, 0o755);
    });
    const film = app.addMovie("Heat");
    app.video(film, "heat.mkv");

    const { status, html } = await app.get(`/movies/${String(film)}/rename`);

    expect(status).toBe(200);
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

  test("refuses an in-place movie torrent while allowing a hardlinked movie", async () => {
    const app = await boot();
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
    const inPlace = app.addMovie("Seeded Film");
    const moviePath = path.join(app.root("movies"), "seed/film.mkv");
    app.insert("downloads", {
      item_id: inPlace,
      download_client_id: clientId,
      client_id: "movie-hash-1",
      release_title: "Seeded Film",
      status: "imported",
      imported_from: JSON.stringify([moviePath]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.video(inPlace, "seed/film.mkv");

    const refused = await app.get(`/movies/${String(inPlace)}/rename`);
    expect(refused.html).toContain("download file itself");
    expect(refused.html).toContain("There is nothing to rename.");
    expect(app.listed(inPlace)).toEqual(["seed/film.mkv"]);

    const linked = app.addMovie("Hardlink Film");
    const copyPath = path.join(app.root("movies"), "..", "dl-hardlink-movie.mkv");
    app.insert("downloads", {
      item_id: linked,
      download_client_id: clientId,
      client_id: "movie-hash-2",
      release_title: "Hardlink Film",
      status: "imported",
      imported_from: JSON.stringify([copyPath]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.video(linked, "hl/film.mkv");
    linkSync(path.join(app.root("movies"), "hl/film.mkv"), copyPath);

    const response = await confirm(app, `/movies/${String(linked)}/rename`);
    expect(said(response)).toContain('Renamed 1 file of "Hardlink Film".');
    expect(app.listed(linked)).toEqual(["Hardlink Film (2020)/Hardlink Film (2020) - 1080p WEB-DL.mkv"]);
    expect(existsSync(copyPath)).toBe(true);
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

  test("books expose rename links and bulk selection on /books", async () => {
    const app = await boot(["books"]);
    const { bookId, items } = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = items.ebook ?? 0;
    const audiobook = items.audiobook ?? 0;

    const list = await app.get("/books");
    const detail = await app.get(`/books/${String(bookId)}`);
    const ebookPage = await app.get(`/ebooks/${String(ebook)}/rename`);
    const audiobookPage = await app.get(`/audiobooks/${String(audiobook)}/rename`);

    expect(list.html).toContain('action="/books/rename-selected"');
    expect(detail.html).toContain(`/ebooks/${String(ebook)}/rename`);
    expect(detail.html).toContain(`/audiobooks/${String(audiobook)}/rename`);
    expect(ebookPage.status).toBe(200);
    expect(audiobookPage.status).toBe(200);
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
    const planned = planRename(app.db, { item, template: "{{title}}/ignored.{{ext}}" });

    expect(planned.parts[0]?.files.map(({ to }) => path.relative(app.root("music"), to)).toSorted()).toEqual(
      imported.placements.map(({ relativePath }) => relativePath).toSorted(),
    );

    app.db.run("UPDATE items SET year = NULL WHERE id = ?", [album]);
    const yearless = app.library.findItemById(album);
    expect(yearless).not.toBeNull();
    if (yearless === null) return;
    expect(
      planRename(app.db, { item: yearless, template: null }).parts[0]?.files.map(({ to }) =>
        path.relative(app.root("music"), to),
      ),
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
      planRename(app.db, { item, template: null }),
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

    // Identical cover in each disc folder moves one and leaves the duplicate behind; undo stays clean.
    const sameCover = app.addAlbum("SameCover", "2020-01-05");
    app.audio(sameCover, "same/CD 1/01.flac", {
      trackId: app.addTrack(sameCover, { disc: 1, position: 1, title: "A" }),
    });
    app.audio(sameCover, "same/CD 2/01.flac", {
      trackId: app.addTrack(sameCover, { disc: 2, position: 1, title: "B" }),
    });
    app.put("music", "same/CD 1/cover.jpg", "identical-cover-bytes");
    app.put("music", "same/CD 2/cover.jpg", "identical-cover-bytes");
    const sameRes = await confirm(app, `/music/${String(sameCover)}/rename`);
    expect(said(sameRes)).toContain('Renamed 3 files of "SameCover".');
    expect(app.has("music", "Artist/SameCover (2020)/cover.jpg")).toBe(true);
    expect(app.has("music", "same/CD 1/cover.jpg")).toBe(false);
    expect(app.has("music", "same/CD 2/cover.jpg")).toBe(true);
    await app.post(undoPath(sameRes));
    expect(app.has("music", "same/CD 1/cover.jpg")).toBe(true);
    expect(app.has("music", "same/CD 2/cover.jpg")).toBe(true);
    expect(app.has("music", "Artist/SameCover (2020)")).toBe(false);

    // Companion collision across disc subfolders with differing bytes stops the whole album.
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

describe("books (ebooks and audiobooks)", () => {
  test("renames an ebook into its series folder with sidecars and cover intact, warns, and undoes", async () => {
    const app = await boot(["books"]);
    const { items } = app.addBook({
      title: "Dune",
      series: { name: "Dune Chronicles", position: "1" },
      formats: ["ebook"],
    });
    const ebook = items.ebook ?? 0;
    const page = `/ebooks/${String(ebook)}/rename`;
    const opfBytes = '<package><metadata><meta name="cevarr:generator" content="abc"/></metadata></package>';
    app.bookFile(ebook, "incoming/dune.epub", { content: "epub-bytes" });
    app.put("ebooks", "incoming/dune.txt");
    app.put("ebooks", "incoming/cover.jpg");
    app.put("ebooks", "incoming/metadata.opf", opfBytes);
    const seed = path.join(app.root("ebooks"), "..", "seed-dune.epub");
    linkSync(path.join(app.root("ebooks"), "incoming/dune.epub"), seed);

    const preview = await app.get(page);
    const targetFolder = "Frank Herbert/Dune Chronicles/01 - Dune";
    expect(preview.html).toContain("readers may lose your place");
    expect(preview.html).toContain(`${targetFolder}/Dune.epub`);
    expect(preview.html).toContain("incoming/cover.jpg");
    expect(preview.html).toContain("incoming/metadata.opf");
    expect(app.has("ebooks", "incoming/dune.epub")).toBe(true);

    const response = await confirm(app, page);
    expect(said(response)).toContain('Renamed 4 files of "Dune".');
    expect(app.listed(ebook)).toEqual([`${targetFolder}/Dune.epub`]);
    expect(app.has("ebooks", `${targetFolder}/Dune.txt`)).toBe(true);
    expect(app.has("ebooks", `${targetFolder}/cover.jpg`)).toBe(true);
    const opfPath = path.join(app.root("ebooks"), `${targetFolder}/metadata.opf`);
    expect(readFileSync(opfPath, "utf8")).toBe(opfBytes);
    const moved = path.join(app.root("ebooks"), `${targetFolder}/Dune.epub`);
    expect(readFileSync(moved, "utf8")).toBe("epub-bytes");
    expect(statSync(moved).ino).toBe(statSync(seed).ino);
    expect(app.has("ebooks", "incoming")).toBe(false);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain('The files of "Dune" have their former names again.');
    expect(app.has("ebooks", "incoming/dune.epub")).toBe(true);
    expect(app.has("ebooks", "incoming/dune.txt")).toBe(true);
    expect(app.has("ebooks", "incoming/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "incoming/metadata.opf")).toBe(true);
    expect(app.has("ebooks", targetFolder)).toBe(false);
  });

  test("renames a multi-part audiobook in natural order across Part folders, warns, emits media.moved and undoes", async () => {
    const app = await boot(["books"]);
    const { items } = app.addBook({ title: "Dune", formats: ["audiobook"] });
    const audiobook = items.audiobook ?? 0;
    const page = `/audiobooks/${String(audiobook)}/rename`;
    app.bookFile(audiobook, "raw/Part 02/10.mp3", { module: "audiobooks", content: "part-ten" });
    app.bookFile(audiobook, "raw/Part 01/02.mp3", { module: "audiobooks", content: "part-two" });
    app.put("audiobooks", "raw/Part 01/02.lrc");
    app.put("audiobooks", "raw/cover.jpg");
    app.put("audiobooks", "raw/metadata.opf");
    app.put("audiobooks", "raw/booklet.pdf");

    const preview = await app.get(page);
    const targetFolder = "Frank Herbert/Dune";
    expect(preview.html).toContain("lose your place in the book or play counts");
    expect(preview.html).toContain(`${targetFolder}/Dune - 01.mp3`);
    expect(preview.html).toContain(`${targetFolder}/Dune - 02.mp3`);

    const response = await confirm(app, page);
    expect(said(response)).toContain('Renamed 6 files of "Dune".');
    expect(app.listed(audiobook)).toEqual([`${targetFolder}/Dune - 01.mp3`, `${targetFolder}/Dune - 02.mp3`]);
    const part1 = path.join(app.root("audiobooks"), `${targetFolder}/Dune - 01.mp3`);
    const part2 = path.join(app.root("audiobooks"), `${targetFolder}/Dune - 02.mp3`);
    expect(readFileSync(part1, "utf8")).toBe("part-two");
    expect(readFileSync(part2, "utf8")).toBe("part-ten");
    expect(app.has("audiobooks", `${targetFolder}/Dune - 01.lrc`)).toBe(true);
    expect(app.has("audiobooks", `${targetFolder}/cover.jpg`)).toBe(true);
    expect(app.has("audiobooks", `${targetFolder}/metadata.opf`)).toBe(true);
    expect(app.has("audiobooks", `${targetFolder}/booklet.pdf`)).toBe(true);
    expect(app.has("audiobooks", "raw")).toBe(false);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain('The files of "Dune" have their former names again.');
    expect(app.has("audiobooks", "raw/Part 01/02.mp3")).toBe(true);
    expect(app.has("audiobooks", "raw/Part 02/10.mp3")).toBe(true);
    expect(app.has("audiobooks", "raw/Part 01/02.lrc")).toBe(true);
    expect(app.has("audiobooks", "raw/cover.jpg")).toBe(true);
    expect(app.has("audiobooks", "raw/booklet.pdf")).toBe(true);

    const item = app.library.findItemById(audiobook);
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
      planRename(app.db, { item, template: null }),
    );
    const paths = events.flat().flatMap(({ from, to }) => [from, to]);
    const serverLibrary = { id: "1", name: "Books", folders: [app.root("audiobooks")] };
    const scanned = changedFolders(serverLibrary, [serverLibrary], paths);
    expect(scanned).toContain(path.join(app.root("audiobooks"), "raw/Part 01"));
    expect(scanned).toContain(path.join(app.root("audiobooks"), "raw"));
    expect(scanned).toContain(path.join(app.root("audiobooks"), targetFolder));
  });

  test("keeps a shared ebook and audiobook folder safe without stealing the sibling format", async () => {
    const app = await boot(["books"]);
    const { items } = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = items.ebook ?? 0;
    const audiobook = items.audiobook ?? 0;
    app.bookFile(ebook, "shared/dune.epub", { module: "ebooks", rootModule: "ebooks" });
    app.bookFile(audiobook, "shared/dune.m4b", { module: "audiobooks", rootModule: "ebooks" });
    app.put("ebooks", "shared/dune.txt");
    app.put("ebooks", "shared/cover.jpg");
    app.put("ebooks", "shared/metadata.opf");

    await confirm(app, `/ebooks/${String(ebook)}/rename`);

    expect(app.listed(ebook)).toEqual(["Frank Herbert/Dune/Dune.epub"]);
    expect(app.has("ebooks", "Frank Herbert/Dune/Dune.txt")).toBe(true);
    expect(app.has("ebooks", "shared/dune.m4b")).toBe(true);
    expect(app.has("ebooks", "shared/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "shared/metadata.opf")).toBe(true);
  });

  test("uses apartPaths when another book is nested under the target folder", async () => {
    const app = await boot(["books"]);
    const { items } = app.addBook({ title: "Dune", year: 1965, formats: ["ebook"] });
    const other = app.addBook({ title: "Sub", year: 1966, formats: ["ebook"] });
    const ebook = items.ebook ?? 0;
    app.bookFile(ebook, "incoming/dune.epub");
    app.bookFile(other.items.ebook ?? 0, "Frank Herbert/Dune/Nested/sub.epub");

    await confirm(app, `/ebooks/${String(ebook)}/rename`);

    expect(app.listed(ebook)).toEqual(["Frank Herbert/Dune (1965)/Dune.epub"]);
  });

  test("bulk rename on /books handles mixed formats and format filtering, with undo returning to /books", async () => {
    const app = await boot(["books"]);
    const first = app.addBook({ title: "Dune", formats: ["ebook"] });
    const second = app.addBook({ title: "Foundation", author: "Isaac Asimov", year: 1951, formats: ["audiobook"] });
    const right = app.addBook({ title: "Already", author: "Ursula", year: 1970, formats: ["ebook"] });
    app.bookFile(first.items.ebook ?? 0, "dune.epub");
    app.bookFile(second.items.audiobook ?? 0, "foundation.mp3", { module: "audiobooks" });
    app.bookFile(right.items.ebook ?? 0, "Ursula/Already/Already.epub");

    const preview = await app.post("/books/rename-selected", [
      ["ids", String(first.bookId)],
      ["ids", String(second.bookId)],
      ["ids", String(right.bookId)],
    ]);
    const html = await preview.text();
    expect(html).toContain("2 files of 2 books");
    expect(html).toContain("players and readers may lose your place or play counts");
    expect(html).not.toContain("Ursula/Already");

    const response = await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);
    expect(said(response)).toContain("Renamed 2 files of 2 books.");
    expect(response.headers.get("location")).toStartWith("/books");
    expect(app.listed(first.items.ebook ?? 0)).toEqual(["Frank Herbert/Dune/Dune.epub"]);
    expect(app.listed(second.items.audiobook ?? 0)).toEqual(["Isaac Asimov/Foundation/Foundation.mp3"]);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain("The files of 2 books have their former names again.");
    expect(undone.headers.get("location")).toBe("/books");
    expect(app.listed(first.items.ebook ?? 0)).toEqual(["dune.epub"]);
    expect(app.listed(second.items.audiobook ?? 0)).toEqual(["foundation.mp3"]);

    const ebookOnly = await app.post("/books/rename-selected", [
      ["ids", String(first.bookId)],
      ["ids", String(second.bookId)],
      ["format", "ebook"],
    ]);
    const ebookHtml = await ebookOnly.text();
    expect(ebookHtml).toContain("1 file of 1 ebook");
    expect(ebookHtml).not.toContain("foundation.mp3");
  });

  test("refuses in-place torrents, collisions, and post-preview changes for books", async () => {
    const app = await boot(["books"]);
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
    const inPlace = app.addBook({ title: "Seeded", formats: ["ebook"] });
    const other = app.addBook({ title: "OtherOwner", formats: ["ebook"] });
    const seedPath = path.join(app.root("ebooks"), "seed/book.epub");
    app.insert("downloads", {
      item_id: other.items.ebook ?? 0,
      download_client_id: clientId,
      client_id: "book-hash-1",
      release_title: "Seeded EPUB",
      status: "imported",
      imported_from: JSON.stringify([seedPath]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.bookFile(inPlace.items.ebook ?? 0, "seed/book.epub");
    const refused = await app.get(`/ebooks/${String(inPlace.items.ebook ?? 0)}/rename`);
    expect(refused.html).toContain("download file itself");
    expect(refused.html).toContain("There is nothing to rename.");

    const twinCover = app.addBook({ title: "TwinAudio", formats: ["audiobook"] });
    const twinId = twinCover.items.audiobook ?? 0;
    app.bookFile(twinId, "twin/Part 01/a.mp3", { module: "audiobooks" });
    app.bookFile(twinId, "twin/Part 02/b.mp3", { module: "audiobooks" });
    app.put("audiobooks", "twin/Part 01/cover.jpg");
    app.put("audiobooks", "twin/Part 02/cover.jpg");
    const twinPage = await app.get(`/audiobooks/${String(twinId)}/rename`);
    expect(twinPage.html).toContain("both become cover.jpg.");
    expect(twinPage.html).toContain("There is nothing to rename.");
    expect(app.listed(twinId)).toEqual(["twin/Part 01/a.mp3", "twin/Part 02/b.mp3"]);

    const taken = app.addBook({ title: "Occupied", formats: ["ebook"] });
    const holder = app.addBook({ title: "Occupied", formats: ["ebook"] });
    app.bookFile(taken.items.ebook ?? 0, "taken/old.epub");
    app.bookFile(holder.items.ebook ?? 0, "Frank Herbert/Occupied/Occupied.epub");
    const takenPage = await app.get(`/ebooks/${String(taken.items.ebook ?? 0)}/rename`);
    expect(takenPage.html).toContain("Another book is already in");
    expect(takenPage.html).toContain("There is nothing to rename.");

    const edited = app.addBook({ title: "EditedBook", formats: ["ebook"] });
    const editId = edited.items.ebook ?? 0;
    const editPage = `/ebooks/${String(editId)}/rename`;
    app.bookFile(editId, "edited/book.epub");
    const preview = await app.get(editPage);
    const full = path.join(app.root("ebooks"), "edited/book.epub");
    writeFileSync(full, "changed-book-bytes");
    const later = new Date(Date.now() + 10_000);
    utimesSync(full, later, later);
    const stale = await app.post(editPage, [["listing", hidden(preview.html, "listing")]]);
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("Check the list and confirm again.");
    expect(app.listed(editId)).toEqual(["edited/book.epub"]);
  });

  test("names multi-format ebooks individually without part numbers, and stops duplicate ebook extensions", async () => {
    const app = await boot(["books"]);
    const { items } = app.addBook({ title: "Dune", formats: ["ebook"] });
    const ebook = items.ebook ?? 0;
    app.bookFile(ebook, "incoming/dune.epub");
    app.bookFile(ebook, "incoming/dune.pdf");

    await confirm(app, `/ebooks/${String(ebook)}/rename`);

    expect(app.listed(ebook)).toEqual(["Frank Herbert/Dune/Dune.epub", "Frank Herbert/Dune/Dune.pdf"]);

    const dup = app.addBook({ title: "Duplicate", author: "Author", year: 1990, formats: ["ebook"] });
    const dupId = dup.items.ebook ?? 0;
    app.bookFile(dupId, "dup/a.epub");
    app.bookFile(dupId, "dup/b.epub");

    const dupPage = await app.get(`/ebooks/${String(dupId)}/rename`);
    expect(dupPage.html).toContain("would get the same name");
    expect(dupPage.html).toContain("There is nothing to rename.");
    expect(app.listed(dupId)).toEqual(["dup/a.epub", "dup/b.epub"]);

    // Stem-matched companions beside different ebook formats would collide on the same target name.
    const companionClash = app.addBook({ title: "Companions", author: "Author", year: 1991, formats: ["ebook"] });
    const clashId = companionClash.items.ebook ?? 0;
    app.bookFile(clashId, "clash/a.epub");
    app.put("ebooks", "clash/a.opf", "opf-a");
    app.bookFile(clashId, "clash/b.pdf");
    app.put("ebooks", "clash/b.opf", "opf-b");

    const clashPage = await app.get(`/ebooks/${String(clashId)}/rename`);
    expect(clashPage.html).toContain("both become Companions.opf.");
    expect(clashPage.html).toContain("There is nothing to rename.");
    expect(app.listed(clashId)).toEqual(["clash/a.epub", "clash/b.pdf"]);
    const ebooksRoot = app.root("ebooks");
    expect(readFileSync(path.join(ebooksRoot, "clash/a.opf"), "utf8")).toBe("opf-a");
    expect(readFileSync(path.join(ebooksRoot, "clash/b.opf"), "utf8")).toBe("opf-b");
    expect(() => {
      assertRenames(
        [
          { from: path.join(ebooksRoot, "clash/a.opf"), to: path.join(ebooksRoot, "dup.opf") },
          { from: path.join(ebooksRoot, "clash/b.opf"), to: path.join(ebooksRoot, "dup.opf") },
        ],
        ebooksRoot,
      );
    }).toThrow("both become dup.opf");
  });

  test("deduplicates identical covers across separate folders of one book under the same root", async () => {
    const app = await boot(["books"]);
    const dune = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = dune.items.ebook ?? 0;
    const audiobook = dune.items.audiobook ?? 0;
    app.bookFile(ebook, "old-a/dune.epub", { module: "ebooks", rootModule: "ebooks" });
    app.put("ebooks", "old-a/cover.jpg", "identical-cover");
    app.bookFile(audiobook, "old-b/dune.m4b", { module: "audiobooks", rootModule: "ebooks" });
    app.put("ebooks", "old-b/cover.jpg", "identical-cover");

    const preview = await app.post("/books/rename-selected", [["ids", String(dune.bookId)]]);
    const html = await preview.text();
    expect(html).toContain("3 files of 1 book");
    expect(html).not.toContain("both become cover.jpg");

    const response = await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);
    expect(said(response)).toContain('Renamed 3 files of "Dune".');
    expect(app.listed(ebook)).toEqual(["Frank Herbert/Dune/Dune.epub"]);
    expect(app.listed(audiobook)).toEqual(["Frank Herbert/Dune/Dune.m4b"]);
    expect(app.has("ebooks", "Frank Herbert/Dune/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "old-a/cover.jpg")).toBe(false);
    expect(app.has("ebooks", "old-b/cover.jpg")).toBe(true);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain('The files of "Dune" have their former names again.');
    expect(app.has("ebooks", "old-a/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "old-b/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "Frank Herbert/Dune")).toBe(false);
  });

  test("rolls back the first root folder when a book's second root folder fails mid-rename", async () => {
    const app = await boot(["books"]);
    const dune = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = dune.items.ebook ?? 0;
    const audiobook = dune.items.audiobook ?? 0;
    app.bookFile(ebook, "old/dune.epub", { module: "ebooks" });
    app.bookFile(audiobook, "old/dune.m4b", { module: "audiobooks" });

    const preview = await app.post("/books/rename-selected", [["ids", String(dune.bookId)]]);
    const html = await preview.text();
    const audioRoot = app.root("audiobooks");
    chmodSync(audioRoot, 0o555);
    cleanups.push(() => {
      chmodSync(audioRoot, 0o755);
    });

    const response = await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);

    if (process.getuid?.() !== 0) {
      expect(said(response)).toContain("keep their names");
      expect(app.listed(ebook)).toEqual(["old/dune.epub"]);
      expect(app.listed(audiobook)).toEqual(["old/dune.m4b"]);
      expect(app.has("ebooks", "old/dune.epub")).toBe(true);
      expect(app.has("ebooks", "Frank Herbert/Dune/Dune.epub")).toBe(false);
      expect(app.has("ebooks", "Frank Herbert")).toBe(false);
    }
  });

  test("plans both formats of one book together, moves shared cover and opf, counts distinct books, and undoes", async () => {
    const app = await boot(["books"]);
    const dune = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = dune.items.ebook ?? 0;
    const audiobook = dune.items.audiobook ?? 0;
    app.bookFile(ebook, "shared/dune.epub", { module: "ebooks", rootModule: "ebooks" });
    app.bookFile(audiobook, "shared/dune.m4b", { module: "audiobooks", rootModule: "ebooks" });
    app.put("ebooks", "shared/cover.jpg", "cover-bytes");
    app.put("ebooks", "shared/metadata.opf", "opf-bytes");

    const preview = await app.post("/books/rename-selected", [["ids", String(dune.bookId)]]);
    const html = await preview.text();
    expect(html).toContain("4 files of 1 book");
    expect(html).not.toContain("2 books");
    expect(html).toContain("shared/cover.jpg");
    expect(html).toContain("shared/metadata.opf");
    expect(html).toContain("players and readers may lose your place or play counts");

    const response = await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);
    expect(said(response)).toContain('Renamed 4 files of "Dune".');
    expect(app.listed(ebook)).toEqual(["Frank Herbert/Dune/Dune.epub"]);
    expect(app.listed(audiobook)).toEqual(["Frank Herbert/Dune/Dune.m4b"]);
    expect(app.has("ebooks", "Frank Herbert/Dune/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "Frank Herbert/Dune/metadata.opf")).toBe(true);
    expect(app.has("ebooks", "shared")).toBe(false);

    const undone = await app.post(undoPath(response));
    expect(said(undone)).toContain('The files of "Dune" have their former names again.');
    expect(app.listed(ebook)).toEqual(["shared/dune.epub"]);
    expect(app.listed(audiobook)).toEqual(["shared/dune.m4b"]);
    expect(app.has("ebooks", "shared/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "shared/metadata.opf")).toBe(true);
    expect(app.has("ebooks", "Frank Herbert/Dune")).toBe(false);

    // Selecting two books where one has both formats counts 2 books, not 3.
    const second = app.addBook({ title: "Foundation", author: "Isaac Asimov", year: 1951, formats: ["audiobook"] });
    app.bookFile(second.items.audiobook ?? 0, "foundation.mp3", { module: "audiobooks" });
    const twoPreview = await app.post("/books/rename-selected", [
      ["ids", String(dune.bookId)],
      ["ids", String(second.bookId)],
    ]);
    const twoHtml = await twoPreview.text();
    expect(twoHtml).toContain("5 files of 2 books");
    const twoDone = await app.post("/books/rename-selected/confirm", [
      ["items", hidden(twoHtml, "items")],
      ["listing", hidden(twoHtml, "listing")],
    ]);
    expect(said(twoDone)).toContain("Renamed 5 files of 2 books.");
    const twoUndone = await app.post(undoPath(twoDone));
    expect(said(twoUndone)).toContain("The files of 2 books have their former names again.");
  });

  test("keeps shared cover and opf behind when one format in the shared folder cannot move", async () => {
    const app = await boot(["books"]);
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
    const dune = app.addBook({ title: "Dune", formats: ["ebook", "audiobook"] });
    const ebook = dune.items.ebook ?? 0;
    const audiobook = dune.items.audiobook ?? 0;
    const seedPath = path.join(app.root("ebooks"), "shared/dune.epub");
    app.insert("downloads", {
      item_id: ebook,
      download_client_id: clientId,
      client_id: "shared-seed-hash",
      release_title: "Dune EPUB",
      status: "imported",
      imported_from: JSON.stringify([seedPath]),
      grabbed_at: "2020-01-05",
      updated_at: "2020-01-05",
    });
    app.bookFile(ebook, "shared/dune.epub", { module: "ebooks", rootModule: "ebooks" });
    app.bookFile(audiobook, "shared/dune.m4b", { module: "audiobooks", rootModule: "ebooks" });
    app.put("ebooks", "shared/cover.jpg");
    app.put("ebooks", "shared/metadata.opf");

    const preview = await app.post("/books/rename-selected", [["ids", String(dune.bookId)]]);
    const html = await preview.text();
    expect(html).toContain("1 file of 1 audiobook");
    expect(html).toContain("download file itself");

    await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);
    expect(app.listed(audiobook)).toEqual(["Frank Herbert/Dune/Dune.m4b"]);
    expect(app.listed(ebook)).toEqual(["shared/dune.epub"]);
    expect(app.has("ebooks", "shared/cover.jpg")).toBe(true);
    expect(app.has("ebooks", "shared/metadata.opf")).toBe(true);
  });

  test("keeps two different books with the same title and author apart within one selection", async () => {
    const app = await boot(["books"]);
    const first = app.addBook({ title: "Dune", author: "Frank Herbert", year: 1965, formats: ["ebook"] });
    const second = app.addBook({ title: "Dune", author: "Frank Herbert", year: 1984, formats: ["audiobook"] });
    app.bookFile(first.items.ebook ?? 0, "old-a/dune.epub", { module: "ebooks", rootModule: "ebooks" });
    app.bookFile(second.items.audiobook ?? 0, "old-b/dune.mp3", { module: "audiobooks", rootModule: "ebooks" });

    const preview = await app.post("/books/rename-selected", [
      ["ids", String(first.bookId)],
      ["ids", String(second.bookId)],
    ]);
    const html = await preview.text();
    expect(html).toContain("Frank Herbert/Dune/Dune.epub");
    expect(html).toContain("Another book is already in");

    await app.post("/books/rename-selected/confirm", [
      ["items", hidden(html, "items")],
      ["listing", hidden(html, "listing")],
    ]);
    expect(app.listed(first.items.ebook ?? 0)).toEqual(["Frank Herbert/Dune/Dune.epub"]);
    expect(app.listed(second.items.audiobook ?? 0)).toEqual(["old-b/dune.mp3"]);

    // Nested different books in one selection are placed apart via apartPaths.
    const parentBook = app.addBook({ title: "Saga", author: "Ursula", year: 1970, formats: ["ebook"] });
    const nestedBook = app.addBook({
      title: "Part Two",
      author: "Ursula",
      year: 1972,
      series: { name: "Saga", position: "2" },
      formats: ["audiobook"],
    });
    app.bookFile(parentBook.items.ebook ?? 0, "nest-a/saga.epub", { module: "ebooks", rootModule: "ebooks" });
    app.bookFile(nestedBook.items.audiobook ?? 0, "nest-b/two.mp3", { module: "audiobooks", rootModule: "ebooks" });

    const nestedPreview = await app.post("/books/rename-selected", [
      ["ids", String(parentBook.bookId)],
      ["ids", String(nestedBook.bookId)],
    ]);
    const nestedHtml = await nestedPreview.text();
    await app.post("/books/rename-selected/confirm", [
      ["items", hidden(nestedHtml, "items")],
      ["listing", hidden(nestedHtml, "listing")],
    ]);
    expect(app.listed(parentBook.items.ebook ?? 0)).toEqual(["Ursula/Saga/Saga.epub"]);
    expect(app.listed(nestedBook.items.audiobook ?? 0)).toEqual(["Ursula/Part Two (1972)/Part Two.mp3"]);
  });

  test("does not treat a numeric book folder like 300 as a disc subfolder of the author folder", async () => {
    const app = await boot(["books"]);
    const comic = app.addBook({ title: "300", author: "Frank Miller", year: 1998, formats: ["audiobook"] });
    const audiobook = comic.items.audiobook ?? 0;
    app.bookFile(audiobook, "Unsorted/300/old.mp3", { module: "audiobooks" });
    app.put("audiobooks", "Unsorted/300/cover.jpg", "book-cover");
    app.put("audiobooks", "Unsorted/author-notes.txt", "keep-here");

    await confirm(app, `/audiobooks/${String(audiobook)}/rename`);

    expect(app.listed(audiobook)).toEqual(["Frank Miller/300/300.mp3"]);
    expect(app.has("audiobooks", "Frank Miller/300/cover.jpg")).toBe(true);
    expect(app.has("audiobooks", "Unsorted/author-notes.txt")).toBe(true);
    expect(app.has("audiobooks", "Frank Miller/author-notes.txt")).toBe(false);
    expect(app.has("audiobooks", "Frank Miller/300/author-notes.txt")).toBe(false);
  });
});
