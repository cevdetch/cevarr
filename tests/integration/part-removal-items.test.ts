import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBooksRepository } from "../../src/core/books/repository";
import type { DeletedDownloadOutcome } from "../../src/core/downloads/service";
import { createMediaFilesRepository } from "../../src/core/import/repository";
import { executePartRemoval } from "../../src/core/library/part-removal";
import { planPartRemoval } from "../../src/core/library/part-removal-plan";
import type { PartRemovalPlan } from "../../src/core/library/part-removal-plan";
import { createVersionsRepository } from "../../src/core/library/versions";
import { readFlash } from "../../src/ui/flash";
import { bookSources } from "../fixtures/book-sources";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (fn) => fn()));
});

interface Fixture {
  readonly app: LibraryApp;
  readonly dir: string;
  readonly roots: Readonly<Record<string, string>>;
  readonly removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[];
  readonly events: { readonly name: string; readonly payload: unknown }[];
  readonly addFile: (
    target: { readonly module: "movies" | "music" | "ebooks" | "audiobooks"; readonly itemId: number },
    relative: string,
    opts?: { readonly downloadId?: number | null; readonly versionId?: number | null; readonly quality?: string },
  ) => number;
  readonly addDownload: (itemId: number, releaseTitle: string, opts?: { readonly status?: string }) => number;
  readonly setClientOutcome: (outcome: DeletedDownloadOutcome["outcome"]) => void;
  readonly setDeleteError: (error: Error | null) => void;
}

async function setup(): Promise<Fixture> {
  const removedDownloads: { readonly ids: readonly number[]; readonly deleteFiles: boolean }[] = [];
  const events: { readonly name: string; readonly payload: unknown }[] = [];
  let nextOutcome: DeletedDownloadOutcome["outcome"] = "done";
  let deleteError: Error | null = null;
  const app = await bootLibraryApp({
    modules: ["movies", "music", "books"],
    bookSources: bookSources({}),
  });
  cleanups.push(app.close);
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-part-removal-items-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const roots: Record<string, string> = {};
  for (const mod of ["movies", "music", "ebooks", "audiobooks"] as const) {
    const folder = path.join(dir, mod);
    mkdirSync(folder, { recursive: true });
    app.library.addRootFolder(mod, folder);
    roots[mod] = folder;
  }
  const client = app.downloads.createDownloadClient({
    name: "qBittorrent",
    type: "qbittorrent",
    baseUrl: "http://qb.test",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });

  Object.assign(app.downloadsService, {
    deleteDownloads: async (
      ids: readonly number[],
      deleteFiles: boolean,
    ): Promise<readonly DeletedDownloadOutcome[]> => {
      await Promise.resolve();
      if (deleteError !== null) {
        throw deleteError;
      }
      removedDownloads.push({ ids: [...ids], deleteFiles });
      return ids.map((id) => {
        const row = app.downloads.findDownload(id);
        if (nextOutcome === "done" && row !== null) {
          app.downloads.updateDownload(id, { status: "deleted" });
        }
        return { downloadId: id, releaseTitle: row?.releaseTitle ?? "", outcome: nextOutcome };
      });
    },
  });

  const mediaFiles = createMediaFilesRepository(app.db);
  const addFile = (
    target: { readonly module: "movies" | "music" | "ebooks" | "audiobooks"; readonly itemId: number },
    relative: string,
    opts: { readonly downloadId?: number | null; readonly versionId?: number | null; readonly quality?: string } = {},
  ): number => {
    const root = roots[target.module] ?? dir;
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "media-bytes");
    return mediaFiles.createMediaFile({
      itemId: target.itemId,
      path: full,
      relativePath: relative,
      size: 2048,
      quality: opts.quality ?? "1080p BluRay",
      codec: "HEVC",
      hdr: null,
      language: "en",
      releaseGroup: "GRP",
      sourceDownloadId: opts.downloadId ?? null,
      versionId: opts.versionId ?? null,
    }).id;
  };
  const addDownload = (itemId: number, releaseTitle: string, opts: { readonly status?: string } = {}): number =>
    app.downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle,
      clientId: `hash-${releaseTitle}`,
      category: "cat",
      size: 0,
      status: opts.status ?? "imported",
    }).id;
  return {
    app,
    dir,
    roots,
    removedDownloads,
    events,
    addFile,
    addDownload,
    setClientOutcome: (outcome) => {
      nextOutcome = outcome;
    },
    setDeleteError: (error) => {
      deleteError = error;
    },
  };
}

function mustPlan(
  app: LibraryApp,
  module: "movies" | "music" | "ebooks" | "audiobooks",
  itemId: number,
): PartRemovalPlan {
  const plan = planPartRemoval(app, { module, itemId, scope: { kind: "item" } });
  if (plan === null) {
    throw new Error(`expected plan for ${module} ${String(itemId)}`);
  }
  return plan;
}

async function seedBookFormats(f: Fixture): Promise<{
  readonly bookId: number;
  readonly ebookId: number;
  readonly audioId: number;
}> {
  const added = await f.app.post("/books/add/OL1W", [
    ["language", "en"],
    ["format", "ebook"],
  ]);
  const bookId = Number(added.headers.get("location")?.split("/").at(-1));
  await f.app.post(`/books/${String(bookId)}/formats`, [["format", "audiobook"]]);
  const formats = createBooksRepository(f.app.db).listFormats(bookId);
  const ebookId = formats.find((fmt) => fmt.format === "ebook")?.itemId ?? 0;
  const audioId = formats.find((fmt) => fmt.format === "audiobook")?.itemId ?? 0;
  const dlEbook = f.addDownload(ebookId, "Book.EPUB");
  const dlAudio = f.addDownload(audioId, "Book.M4B");
  f.addFile({ module: "ebooks", itemId: ebookId }, "Book/book.epub", { downloadId: dlEbook, quality: "EPUB" });
  f.addFile({ module: "audiobooks", itemId: audioId }, "Book/book.m4b", { downloadId: dlAudio, quality: "M4B" });
  return { bookId, ebookId, audioId };
}

describe("part removal for movies, music and books (#168 Step 3)", () => {
  test("Rule 5, 7, 9, 10, 12, 22, 23: movie with multiple versions unmonitors item + versions, cancels running download, restores exact monitoring", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Heat");
    const versions = createVersionsRepository(f.app.db);
    const v4k = versions.add({ itemId: movieId, name: "4K", qualityProfileId: null, monitor: true });
    const vOff = versions.add({ itemId: movieId, name: "Director's Cut", qualityProfileId: null, monitor: false });
    const dl1 = f.addDownload(movieId, "Heat.1995.1080p");
    const dl2 = f.addDownload(movieId, "Heat.1995.2160p");
    const dlRun = f.addDownload(movieId, "Heat.1995.Remux", { status: "downloading" });
    f.addFile({ module: "movies", itemId: movieId }, "Heat (1995)/Heat.1080p.mkv", { downloadId: dl1 });
    f.addFile({ module: "movies", itemId: movieId }, "Heat (1995)/Heat.4K.mkv", {
      downloadId: dl2,
      versionId: v4k.id,
      quality: "2160p BluRay",
    });

    const detail = await f.app.get(`/movies/${String(movieId)}`);
    expect(detail.status).toBe(200);
    expect(detail.html).toContain(`/movies/${String(movieId)}/files/delete`);

    // Bogus episode query parameter on a movie is ignored.
    const page = await f.app.get(`/movies/${String(movieId)}/files/delete?episode=999`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Delete 2 files");
    expect(page.html).toContain("Main");
    expect(page.html).toContain("4K");
    expect(page.html).toContain(
      "switches off this movie and its other versions (4K, Director&#039;s Cut), and cancels any running download.",
    );
    expect(page.html).toContain("Cancel:");
    expect(page.html).toContain("Heat.1995.Remux");

    const plan = mustPlan(f.app, "movies", movieId);
    const deleted = await executePartRemoval(
      {
        ...f.app,
        publish: (name, payload) => {
          f.events.push({ name, payload });
        },
      },
      { module: "movies", itemId: movieId, scope: { kind: "item" } },
      plan.signature,
    );
    expect(deleted.kind).toBe("deleted");
    if (deleted.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(f.removedDownloads).toEqual([{ ids: [dl1, dl2, dlRun], deleteFiles: true }]);
    expect(f.app.library.findItemById(movieId)?.monitor).toBe(false);
    expect(versions.byId(v4k.id)?.monitor).toBe(false);
    expect(versions.byId(vOff.id)?.monitor).toBe(false);
    expect(f.events.some(({ name }) => name === "media.deleted")).toBe(true);

    const restored = await f.app.post(`/recycled/${String(deleted.recycledId ?? 0)}/restore`, []);
    expect(restored.status).toBe(303);
    expect(readFlash(restored.headers.get("set-cookie"))?.message).toBe(
      'Put back 2 files of "Heat". The torrent does not come back.',
    );
    expect(f.app.library.findItemById(movieId)?.monitor).toBe(true);
    expect(versions.byId(v4k.id)?.monitor).toBe(true);
    expect(versions.byId(vOff.id)?.monitor).toBe(false);
  });

  test("movie without versions: shared torrent kept, unreachable client leftover named, Rule 14 no-torrent, and rollback", async () => {
    const f = await setup();
    const movieA = f.app.addMovie("Movie A");
    const movieB = f.app.addMovie("Movie B");
    const shared = f.addDownload(movieA, "Pack.A.and.B.1080p");
    f.addFile({ module: "movies", itemId: movieA }, "MovieA.mkv", { downloadId: shared });
    f.addFile({ module: "movies", itemId: movieB }, "MovieB.mkv", { downloadId: shared });

    const pageA = await f.app.get(`/movies/${String(movieA)}/files/delete`);
    expect(pageA.status).toBe(200);
    expect(pageA.html).toContain("switches off this movie and cancels any running download.");
    expect(pageA.html).toContain("Disk space is not free until this torrent goes.");
    expect(pageA.html).toContain("Movie B");

    const planA = mustPlan(f.app, "movies", movieA);
    const delA = await executePartRemoval(
      f.app,
      { module: "movies", itemId: movieA, scope: { kind: "item" } },
      planA.signature,
    );
    expect(delA.kind).toBe("deleted");
    expect(f.removedDownloads).toEqual([{ ids: [], deleteFiles: true }]);
    expect(f.app.library.findItemById(movieA)?.monitor).toBe(false);
    expect(f.app.library.findItemById(movieB)?.monitor).toBe(true);

    // Unreachable client still deletes file and names leftover torrent.
    const movieC = f.app.addMovie("Movie C");
    const dlC = f.addDownload(movieC, "Movie.C.1080p");
    f.addFile({ module: "movies", itemId: movieC }, "MovieC.mkv", { downloadId: dlC });
    f.setClientOutcome("unreachable");
    const planC = mustPlan(f.app, "movies", movieC);
    const delC = await executePartRemoval(
      f.app,
      { module: "movies", itemId: movieC, scope: { kind: "item" } },
      planC.signature,
    );
    expect(delC.kind === "deleted" ? delC.leftoverTorrents : []).toEqual(["Movie.C.1080p"]);

    // Rule 14: file without managed torrent + rollback when deleteDownloads throws.
    const movieD = f.app.addMovie("Movie D");
    f.addFile({ module: "movies", itemId: movieD }, "MovieD.mkv");
    const pageD = await f.app.get(`/movies/${String(movieD)}/files/delete`);
    expect(pageD.html).toContain("No torrent managed by Cevarr is tied to the ticked files.");
    const planD = mustPlan(f.app, "movies", movieD);
    f.setDeleteError(new Error("boom"));
    await expect(
      executePartRemoval(f.app, { module: "movies", itemId: movieD, scope: { kind: "item" } }, planD.signature),
    ).rejects.toThrow("boom");
    expect(existsSync(path.join(f.roots.movies ?? f.dir, "MovieD.mkv"))).toBe(true);
    expect(f.app.library.findItemById(movieD)?.monitor).toBe(true);
  });

  test("music album: deletes track files + torrent, unmonitors album, restores files + track_files + monitoring", async () => {
    const f = await setup();
    const albumId = f.app.addAlbum("Kind of Blue");
    const t1 = Number(
      f.app.db
        .query(
          "INSERT INTO album_tracks (item_id, disc, position, title, recording_id, track_id) VALUES (?, 1, 1, 'So What', 'r1', 't1')",
        )
        .run(albumId).lastInsertRowid,
    );
    const t2 = Number(
      f.app.db
        .query(
          "INSERT INTO album_tracks (item_id, disc, position, title, recording_id, track_id) VALUES (?, 1, 2, 'Freddie Freeloader', 'r2', 't2')",
        )
        .run(albumId).lastInsertRowid,
    );
    const dl = f.addDownload(albumId, "Kind.of.Blue.FLAC");
    const f1 = f.addFile({ module: "music", itemId: albumId }, "Kind of Blue/01.flac", {
      downloadId: dl,
      quality: "FLAC",
    });
    const f2 = f.addFile({ module: "music", itemId: albumId }, "Kind of Blue/02.flac", {
      downloadId: dl,
      quality: "FLAC",
    });
    f.app.db.run("INSERT INTO track_files (media_file_id, track_id) VALUES (?, ?)", [f1, t1]);
    f.app.db.run("INSERT INTO track_files (media_file_id, track_id) VALUES (?, ?)", [f2, t2]);

    const albumPage = await f.app.get(`/music/${String(albumId)}`);
    expect(albumPage.status).toBe(200);
    expect(albumPage.html).toContain(`/music/${String(albumId)}/files/delete`);

    const page = await f.app.get(`/music/${String(albumId)}/files/delete`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Delete 2 files");
    expect(page.html).toContain("switches off this album and cancels any running download.");

    const plan = mustPlan(f.app, "music", albumId);
    const deleted = await executePartRemoval(
      f.app,
      { module: "music", itemId: albumId, scope: { kind: "item" } },
      plan.signature,
    );
    expect(deleted.kind).toBe("deleted");
    if (deleted.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(f.removedDownloads).toEqual([{ ids: [dl], deleteFiles: true }]);
    expect(f.app.library.findItemById(albumId)?.monitor).toBe(false);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM track_files").get()?.c).toBe(0);

    const restored = await f.app.post(`/recycled/${String(deleted.recycledId ?? 0)}/restore`, []);
    expect(restored.status).toBe(303);
    expect(readFlash(restored.headers.get("set-cookie"))?.message).toBe(
      'Put back 2 files of "Kind of Blue". The torrent does not come back.',
    );
    expect(f.app.library.findItemById(albumId)?.monitor).toBe(true);
    expect(f.app.db.query<{ c: number }, []>("SELECT count(*) AS c FROM track_files").get()?.c).toBe(2);
  });

  test("books: ebook and audiobook formats delete independently with book breadcrumbs and restore monitoring", async () => {
    const f = await setup();
    const { bookId, ebookId, audioId } = await seedBookFormats(f);
    const bookPage = await f.app.get(`/books/${String(bookId)}`);
    expect(bookPage.html).toContain(`/ebooks/${String(ebookId)}/files/delete`);
    expect(bookPage.html).toContain(`/audiobooks/${String(audioId)}/files/delete`);
    expect(bookPage.html).toContain("Delete files for ebook");
    expect(bookPage.html).toContain("Delete files for audiobook");

    const ebookPage = await f.app.get(`/ebooks/${String(ebookId)}/files/delete`);
    expect(ebookPage.status).toBe(200);
    expect(ebookPage.html).toContain(`href="/books/${String(bookId)}"`);
    expect(ebookPage.html).toContain("switches off this ebook and cancels any running download.");

    const ebookPlan = mustPlan(f.app, "ebooks", ebookId);
    const ebookRes = await f.app.post(`/ebooks/${String(ebookId)}/files/delete`, [
      ["signature", ebookPlan.signature],
      ["intent", "confirm"],
      ["file", String(ebookPlan.files[0]?.id ?? 0)],
    ]);
    expect(ebookRes.status).toBe(303);
    expect(ebookRes.headers.get("location")).toBe(`/books/${String(bookId)}`);
    expect(f.app.library.findItemById(ebookId)?.monitor).toBe(false);
    expect(f.app.library.findItemById(audioId)?.monitor).toBe(true);
    expect(existsSync(path.join(f.roots.audiobooks ?? f.dir, "Book/book.m4b"))).toBe(true);

    const audioPage = await f.app.get(`/audiobooks/${String(audioId)}/files/delete`);
    expect(audioPage.status).toBe(200);
    expect(audioPage.html).toContain("switches off this audiobook and cancels any running download.");
    const audioPlan = mustPlan(f.app, "audiobooks", audioId);
    const audioDel = await executePartRemoval(
      f.app,
      { module: "audiobooks", itemId: audioId, scope: { kind: "item" } },
      audioPlan.signature,
    );
    expect(audioDel.kind).toBe("deleted");
    if (audioDel.kind !== "deleted") {
      throw new Error("expected deleted");
    }
    expect(f.app.library.findItemById(audioId)?.monitor).toBe(false);
    const restored = await f.app.post(`/recycled/${String(audioDel.recycledId ?? 0)}/restore`, []);
    expect(restored.status).toBe(303);
    expect(readFlash(restored.headers.get("set-cookie"))?.message).toContain("The torrent does not come back.");
    expect(f.app.library.findItemById(audioId)?.monitor).toBe(true);
  });

  test("restoring a movie never touches another movie's version when SQLite reuses a deleted version id", async () => {
    const f = await setup();
    const movieA = f.app.addMovie("Movie A");
    const movieB = f.app.addMovie("Movie B");
    const versions = createVersionsRepository(f.app.db);
    const vA = versions.add({ itemId: movieA, name: "4K", qualityProfileId: null, monitor: true });
    f.addFile({ module: "movies", itemId: movieA }, "MovieA.mkv");

    const plan = mustPlan(f.app, "movies", movieA);
    const deleted = await executePartRemoval(
      f.app,
      { module: "movies", itemId: movieA, scope: { kind: "item" } },
      plan.signature,
    );
    expect(deleted.kind).toBe("deleted");
    if (deleted.kind !== "deleted") {
      throw new Error("expected deleted");
    }

    f.app.db.run("DELETE FROM item_versions WHERE id = ?", [vA.id]);
    const vB = versions.add({ itemId: movieB, name: "4K", qualityProfileId: null, monitor: false });
    expect(vB.id).toBe(vA.id);

    const restored = await f.app.post(`/recycled/${String(deleted.recycledId ?? 0)}/restore`, []);
    expect(restored.status).toBe(303);
    expect(f.app.library.findItemById(movieA)?.monitor).toBe(true);
    expect(versions.byId(vB.id)?.monitor).toBe(false);
  });

  test("unticking all files on a movie shows an item message and unticking one album track names the kept file", async () => {
    const f = await setup();
    const movieId = f.app.addMovie("Arrival");
    f.addFile({ module: "movies", itemId: movieId }, "Arrival.mkv");
    const emptyPreview = await f.app.post(`/movies/${String(movieId)}/files/delete`, [["intent", "preview"]]);
    expect(emptyPreview.status).toBe(200);
    const emptyHtml = await emptyPreview.text();
    expect(emptyHtml).toContain("Do not get it again: nothing is unmonitored because no file is ticked.");
    expect(emptyHtml).not.toContain("no episode is left");

    const albumId = f.app.addAlbum("Kind of Blue");
    const dl = f.addDownload(albumId, "Kind.of.Blue.FLAC");
    const f1 = f.addFile({ module: "music", itemId: albumId }, "Kind of Blue/01.flac", {
      downloadId: dl,
      quality: "FLAC",
    });
    f.addFile({ module: "music", itemId: albumId }, "Kind of Blue/02.flac", {
      downloadId: dl,
      quality: "FLAC",
    });

    const partial = await f.app.post(`/music/${String(albumId)}/files/delete`, [
      ["intent", "preview"],
      ["file", String(f1)],
    ]);
    expect(partial.status).toBe(200);
    const partialHtml = await partial.text();
    expect(partialHtml).toContain("Still holds: Kind of Blue/02.flac.");
    expect(partialHtml).not.toContain("Still holds: Kind of Blue.");
  });
});
