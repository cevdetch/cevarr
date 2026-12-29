/* eslint-disable import/max-dependencies -- boots the whole app */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { itemPath } from "../../src/core/libraries";
import { moveItem } from "../../src/core/library/move";
import { filesBeside, renameAll, seriesFolder } from "../../src/core/library/move-files";
import { bootLibraryApp, flashOf, undoPath } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
});

const EPISODE = "Frieren/Season 1/Frieren - S01E01 - The Journey.mkv";
const SUBTITLE = "Frieren/Season 1/Frieren - S01E01 - The Journey.en.srt";
const POSTER = "Frieren/poster.jpg";

interface Booted extends LibraryApp {
  readonly show: number;
  readonly folder: string;
  readonly tv: string;
  readonly anime: string;
  readonly animeFolder: number;
  readonly page: string;
  readonly put: (file: string) => string;
  readonly paths: () => string[];
  readonly history: () => string[];
  /** Posts the move page as it is shown. */
  readonly move: (page?: string) => Promise<Response>;
}

function hiddenValue(html: string, name: string): string {
  return new RegExp(`name="${name}" value="(?<value>[^"]*)"`, "u").exec(html)?.groups?.value ?? "";
}

async function htmlOf(page: Promise<{ readonly html: string }>): Promise<string> {
  const { html } = await page;
  return html;
}

async function statusOf(response: Promise<{ readonly status: number }>): Promise<number> {
  const { status } = await response;
  return status;
}

/** A series in TV with an episode, its subtitle and a poster, and an empty anime folder beside it. */
async function boot(modules: readonly string[] = ["tv", "anime"]): Promise<Booted> {
  const folder = mkdtempSync(path.join(tmpdir(), "cevarr-move-"));
  cleanups.push(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const app = await bootLibraryApp({ modules });
  cleanups.push(app.close);
  const { db, library, get, post } = app;
  const tv = path.join(folder, "tv");
  const anime = path.join(folder, "anime");
  mkdirSync(tv);
  mkdirSync(anime);
  library.addRootFolder("tv", tv);
  library.addRootFolder("anime", anime);
  const put = (file: string): string => {
    const full = path.join(folder, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, file);
    return full;
  };
  const show = app.addSeries("Frieren");
  db.run("UPDATE items SET root_folder_id = ? WHERE id = ?", [library.findRootFolders("tv")[0]?.id ?? 0, show]);
  const video = put(`tv/${EPISODE}`);
  put(`tv/${POSTER}`);
  const fileId = app.addFile(show, EPISODE, { path: video });
  app.insert("subtitle_files", {
    media_file_id: fileId,
    video_path: video,
    path: put(`tv/${SUBTITLE}`),
    language: "en",
    variant: "normal",
    provider: "test",
    provider_file_id: "1",
    release_name: "",
    match: "release",
    sha256: "",
    created_at: "2020-01-05",
  });
  const page = `/tv/${String(show)}/move/anime`;
  const move = async (to = page): Promise<Response> => {
    const { html } = await get(to);
    const response = await post(
      to,
      ["listing", "rootFolderId"].map((name) => [name, hiddenValue(html, name)] as const),
    );
    return response;
  };
  return {
    ...app,
    show,
    folder,
    tv,
    anime,
    animeFolder: library.findRootFolders("anime")[0]?.id ?? 0,
    page,
    put,
    move,
    paths: () =>
      db
        .query<{ path: string }, []>(
          "SELECT path FROM media_files UNION SELECT path FROM subtitle_files UNION SELECT video_path FROM subtitle_files",
        )
        .all()
        .map((row) => path.relative(folder, row.path)),
    history: () =>
      db
        .query<{ type: string }, []>("SELECT event_type AS type FROM history ORDER BY id")
        .all()
        .map((row) => row.type),
  };
}

describe("the series page", () => {
  test("offers the move while the other library is active", async () => {
    const { get, show, page } = await boot();
    const seriesPage = itemPath("tv", show);

    expect(await htmlOf(get(seriesPage))).toContain(`href="${page}"`);
  });

  test("has no trace of a library that is off", async () => {
    const { get, show, page, post } = await boot(["tv", "movies"]);
    const seriesPage = itemPath("tv", show);

    expect(await htmlOf(get(seriesPage))).not.toContain("/move/");
    expect(await statusOf(get(page))).toBe(404);
    expect(await statusOf(post(page))).toBe(404);
  });
});

describe("the move page", () => {
  test("lists every file with its new place", async () => {
    const { get, page, tv, anime } = await boot();

    const { html } = await get(page);

    for (const file of [EPISODE, SUBTITLE, POSTER]) {
      expect(html).toContain(path.join(tv, file));
      expect(html).toContain(path.join(anime, file));
    }
    expect(html).toContain("3 files");
  });

  test("leads nowhere for a movie, an unknown series or its own library", async () => {
    const { get, show, addMovie } = await boot(["tv", "anime", "movies"]);

    const pages = await Promise.all(
      [`/tv/${String(addMovie("Heat"))}/move/anime`, "/tv/999/move/anime", `/tv/${String(show)}/move/tv`].map(
        async (to) => get(to),
      ),
    );

    expect(pages.map(({ status }) => status)).toEqual([404, 404, 404]);
  });

  test("names the reason when anime has no root folder", async () => {
    const { db, get, page } = await boot();
    db.run("DELETE FROM root_folders WHERE module = 'anime'");

    const { html } = await get(page);

    expect(html).toContain("Anime has no root folder.");
    expect(html).not.toContain('name="listing"');
  });
});

describe("a move", () => {
  test("renames the files, so a hardlinked download keeps sharing its data", async () => {
    const { library, move, show, tv, anime, animeFolder, folder, paths, history, releases } = await boot();
    const download = path.join(folder, "download.mkv");
    linkSync(path.join(tv, EPISODE), download);
    const other = releases.listQualityProfilesByMediaType("tv")[0]?.id ?? null;
    releases.setItemQualityProfile(show, other);

    const response = await move();

    expect(response.headers.get("location")).toBe(`/anime/${String(show)}`);
    expect(statSync(path.join(anime, EPISODE)).ino).toBe(statSync(download).ino);
    expect([SUBTITLE, POSTER].map((file) => existsSync(path.join(anime, file)))).toEqual([true, true]);
    expect(existsSync(path.join(tv, "Frieren"))).toBe(false);
    expect(existsSync(tv)).toBe(true);
    expect(library.findItemById(show)).toMatchObject({ module: "anime", rootFolderId: animeFolder });
    expect(releases.findItemQualityProfile(show)).toBeNull();
    expect(paths().toSorted()).toEqual([`anime/${SUBTITLE}`, `anime/${EPISODE}`].toSorted());
    expect(history()).toEqual(["moved"]);
  });

  test("is undone with one press, later files included", async () => {
    const { db, library, releases, move, post, put, addFile, show, tv, anime, paths, history } = await boot();
    const [folder] = library.findRootFolders("tv");
    const profile = releases.listQualityProfilesByMediaType("tv")[0]?.id ?? null;
    releases.setItemQualityProfile(show, profile);
    const undo = undoPath(await move());
    const later = "Frieren/Season 1/Frieren - S01E02 - Later.mkv";
    addFile(show, later, { path: put(`anime/${later}`) });

    const response = await post(undo);

    expect(response.headers.get("location")).toBe(`/tv/${String(show)}`);
    expect([EPISODE, SUBTITLE, POSTER, later].map((file) => existsSync(path.join(tv, file)))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(existsSync(path.join(anime, "Frieren"))).toBe(false);
    expect(library.findItemById(show)).toMatchObject({ module: "tv", rootFolderId: folder?.id });
    expect(releases.findItemQualityProfile(show)?.id ?? null).toBe(profile);
    expect(paths().every((file) => file.startsWith("tv/"))).toBe(true);
    expect(db.query("SELECT relative_path FROM media_files ORDER BY id").values()).toEqual([[EPISODE], [later]]);
    expect(history()).toEqual(["moved", "undone"]);
  });

  test("whose old place is taken again is not undone, and can be tried again", async () => {
    const { get, move, post, put, library, show, anime } = await boot();
    const undo = undoPath(await move());
    put(`tv/${EPISODE}`);

    const response = await post(undo);

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("is there already. Nothing was changed.");
    expect(library.findItemById(show)?.module).toBe("anime");
    expect(existsSync(path.join(anime, EPISODE))).toBe(true);
    expect(await htmlOf(get("/recently-deleted"))).toContain("moved to another library");
  });

  test("cannot be undone once the series is gone", async () => {
    const { get, move, post, show } = await boot();
    const undo = undoPath(await move());
    await post(`/anime/${String(show)}/delete`);

    expect(await htmlOf(get("/recently-deleted"))).not.toContain("moved to another library");
    expect(await statusOf(post(undo))).toBe(410);
  });

  test("of a series without files needs no root folder", async () => {
    const { db, library, addSeries, move } = await boot();
    db.run("DELETE FROM root_folders WHERE module = 'anime'");
    const empty = addSeries("Mushishi");

    await move(`/tv/${String(empty)}/move/anime`);

    expect(library.findItemById(empty)).toMatchObject({ module: "anime", rootFolderId: null });
  });

  test("asks again when a file came after the page was opened", async () => {
    const { get, post, put, page, library, show } = await boot();
    const { html } = await get(page);
    put("tv/Frieren/new.nfo");

    const response = await post(page, [
      ["listing", hiddenValue(html, "listing")],
      ["rootFolderId", hiddenValue(html, "rootFolderId")],
    ]);

    expect(flashOf(response)).toContain("The files changed since the page was opened.");
    expect(library.findItemById(show)?.module).toBe("tv");
  });

  test("takes only its own files from a folder shared with another series", async () => {
    const { addSeries, addFile, put, move, tv, anime } = await boot();
    const shared = "Frieren/Other - S01E01.mkv";
    addFile(addSeries("Other"), shared, { path: put(`tv/${shared}`) });

    await move();

    expect(existsSync(path.join(anime, EPISODE))).toBe(true);
    expect(existsSync(path.join(anime, SUBTITLE))).toBe(true);
    expect(existsSync(path.join(tv, shared))).toBe(true);
    expect(existsSync(path.join(tv, POSTER))).toBe(true);
  });

  test("cut off halfway is finished by moving again", async () => {
    const { move, put, tv, anime, paths, library, show } = await boot();
    rmSync(path.join(tv, EPISODE));
    put(`anime/${EPISODE}`);

    await move();

    expect(library.findItemById(show)?.module).toBe("anime");
    expect(existsSync(path.join(anime, SUBTITLE))).toBe(true);
    expect(paths().every((file) => file.startsWith("anime/"))).toBe(true);
  });
});

describe("a refused move changes nothing", () => {
  test.each([
    [
      "a file is there already",
      "is there already",
      (app: Booted): void => {
        app.put(`anime/${SUBTITLE}`);
      },
    ],
    [
      "an episode is missing",
      "is not on disk",
      (app: Booted): void => {
        rmSync(path.join(app.tv, EPISODE));
      },
    ],
    [
      "an import is writing",
      "An import is writing",
      (app: Booted): void => {
        app.put(`tv/${EPISODE}.cevarr-tmp-${crypto.randomUUID()}`);
      },
    ],
    [
      "a link is among the files",
      "is a link or a special file",
      (app: Booted): void => {
        symlinkSync(app.folder, path.join(app.tv, "Frieren/link"));
      },
    ],
    [
      "the anime folder is gone",
      "does not exist",
      (app: Booted): void => {
        rmSync(app.anime, { recursive: true });
      },
    ],
  ])("when %s", async (_name, reason, prepare) => {
    const app = await boot();
    prepare(app);

    const { html } = await app.get(app.page);
    const response = await app.post(app.page, [["rootFolderId", String(app.animeFolder)]]);

    expect(html).toContain(reason);
    expect(html).not.toContain('name="listing"');
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(reason);
    expect(app.library.findItemById(app.show)?.module).toBe("tv");
    expect(existsSync(path.join(app.tv, POSTER))).toBe(true);
    expect(app.history()).toEqual([]);
  });

  test("when a rename crosses mounts, with the files put back", async () => {
    const { tv, anime } = await boot();
    const files = [EPISODE, SUBTITLE, POSTER].map((file) => ({
      from: path.join(tv, file),
      to: path.join(anime, file),
    }));
    let stored = false;

    expect(() => {
      renameAll(files, {
        root: anime,
        record: () => {
          stored = true;
        },
        rename: (from, to) => {
          if (from === files[1]?.from) {
            throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
          }
          renameSync(from, to);
        },
      });
    }).toThrow("different filesystems or mounts");

    expect(stored).toBe(false);
    expect(files.map(({ from }) => existsSync(from))).toEqual([true, true, true]);
    expect(existsSync(path.join(anime, "Frieren"))).toBe(false);
  });

  test("when the rows cannot be stored, with the files put back", async () => {
    const { db, library, show, tv, animeFolder } = await boot();
    const item = library.findItemById(show);
    const folder = library.findRootFolders("anime").find(({ id }) => id === animeFolder) ?? null;
    if (item === null) {
      throw new Error("The series is missing");
    }

    expect(() =>
      moveItem(
        { db },
        {
          item,
          target: { module: "anime", folder },
          profileId: null,
          record: () => {
            throw new Error("disk full");
          },
        },
      ),
    ).toThrow("disk full");

    expect(existsSync(path.join(tv, EPISODE))).toBe(true);
    expect(library.findItemById(show)?.module).toBe("tv");
  });
});

test("a move tells of the old and the new path of every file", async () => {
  const { db, library, show, tv, anime } = await boot();
  const item = library.findItemById(show);
  const folder = library.findRootFolders("anime")[0] ?? null;
  const events: unknown[] = [];
  if (item === null) {
    throw new Error("The series is missing");
  }

  moveItem(
    {
      db,
      publish: (event, payload) => {
        events.push([event, payload]);
      },
    },
    {
      item,
      target: { module: "anime", folder },
      profileId: null,
      record: (count) => {
        events.push(["recorded", count]);
      },
    },
  );

  const files = [EPISODE, SUBTITLE, POSTER].map((file) => ({ from: path.join(tv, file), to: path.join(anime, file) }));
  expect(events).toEqual([
    ["recorded", 3],
    ["media.moved", { itemId: show, files: files.toSorted((a, b) => (a.from < b.from ? -1 : 1)) }],
  ]);
});

describe("the files of a series", () => {
  test.each([
    ["/tv/Show/Season 1/a.mkv", "/tv/Show"],
    ["/tv/Show/Specials/a.mkv", "/tv/Show"],
    ["/tv/Show/a.mkv", "/tv/Show"],
    ["/tv/Group/Show/S02/a.mkv", "/tv/Group/Show"],
    ["/tv/Season 1/a.mkv", "/tv/Season 1"],
    ["/tv/a.mkv", null],
  ])("%s lies in %s", (video, folder) => {
    expect(seriesFolder("/tv", video)).toBe(folder);
  });

  test("beside a video are those with its name, not with a longer one", async () => {
    const { put } = await boot();
    const video = put("tv/Show.mkv");
    for (const name of ["Show.en.srt", "Show-thumb.jpg", "Show-2.mkv", "Show-2.en.srt", "Showing.srt"]) {
      put(`tv/${name}`);
    }

    expect(
      filesBeside(video)
        .map((file) => path.basename(file))
        .toSorted(),
    ).toEqual(["Show-thumb.jpg", "Show.en.srt"]);
  });
});
