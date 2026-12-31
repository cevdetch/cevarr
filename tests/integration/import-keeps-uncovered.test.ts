/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createImportPipeline, namedEpisodes } from "../../src/core";
import type { ImportFs } from "../../src/core";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

type ImportResult = Awaited<ReturnType<ReturnType<typeof createImportPipeline>["importDownload"]>>;

const apps: LibraryApp[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const realFs: ImportFs = {
  stat: statSync,
  copyFile: async (from, to) => {
    await Promise.resolve();
    copyFileSync(from, to);
  },
  link: linkSync,
  rename: renameSync,
  unlink: unlinkSync,
  rm: rmSync,
  mkdir: (directory, options) => {
    mkdirSync(directory, options);
  },
};

type Mode = "hardlink" | "copy" | "move";

interface Row {
  readonly id: number;
  readonly path: string;
  readonly byHand: number;
  readonly episodes: string | null;
}

interface Source {
  readonly folder: string;
  readonly files: readonly string[];
}

interface Booted extends LibraryApp {
  readonly root: string;
  readonly show: number;
  readonly five: number;
  readonly six: number;
  readonly source: (files: Readonly<Record<string, string>>) => Source;
  readonly run: (from: Source, options?: RunOptions) => Promise<ImportResult>;
  readonly rows: () => Row[];
  readonly relink: (fileId: number, episodes: readonly number[]) => Promise<void>;
  /** Every file under the library, by path inside it, with its content. */
  readonly files: () => Record<string, string>;
  /** An E05 file that was imported and then set to hold E06; its path. */
  readonly mislabelled: (mode?: Mode) => Promise<string>;
}

interface RunOptions {
  readonly mode?: Mode;
  readonly fs?: ImportFs;
  readonly replaceBetter?: boolean;
}

async function boot(): Promise<Booted> {
  const app = await bootLibraryApp();
  apps.push(app);
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-uncovered-"));
  roots.push(root);
  app.library.addRootFolder("tv", path.join(root, "library"));
  const show = app.addSeries("Harbour");
  const season = app.addSeason(show, 1);
  const five = app.addEpisode({ seriesId: show, seasonId: season, number: 5 });
  const six = app.addEpisode({ seriesId: show, seasonId: season, number: 6 });
  app.downloads.createDownloadClient({
    name: "Client",
    type: "qbittorrent",
    baseUrl: "http://localhost:8080",
    username: "admin",
    password: "admin",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });

  let releases = 0;
  function source(files: Readonly<Record<string, string>>): Source {
    releases += 1;
    const folder = path.join(root, "downloads", String(releases));
    mkdirSync(folder, { recursive: true });
    const written = Object.entries(files).map(([name, content]) => {
      const file = path.join(folder, name);
      writeFileSync(file, content);
      return file;
    });
    return { folder, files: written };
  }

  async function run(from: Source, options: RunOptions = {}): Promise<ImportResult> {
    const download = app.downloads.createDownload({
      itemId: show,
      episodeId: null,
      indexerId: null,
      downloadClientId: 1,
      releaseTitle: `Harbour.${from.folder}`,
      clientId: from.folder,
      category: "tv",
      status: "completed",
      size: 0,
    });
    const pipeline = createImportPipeline({ ...app, fs: options.fs ?? realFs });
    const result = await pipeline.importDownload(download.id, {
      sourcePath: from.folder,
      mode: options.mode ?? "hardlink",
      replaceBetter: options.replaceBetter ?? false,
    });
    return result;
  }

  const rows = (): Row[] =>
    app.db
      .query<Row, []>(
        `SELECT id, path, episodes_by_hand AS byHand,
                (SELECT group_concat(episode_id) FROM
                  (SELECT episode_id FROM episode_files WHERE media_file_id = m.id
                   ORDER BY episode_id)) AS episodes
         FROM media_files m ORDER BY id`,
      )
      .all();

  async function relink(fileId: number, episodes: readonly number[]): Promise<void> {
    await app.post(
      `/tv/${String(show)}/files/${String(fileId)}/episodes`,
      episodes.map((id) => ["episode", String(id)] as const),
    );
  }

  function library(): Record<string, string> {
    const base = path.join(root, "library");
    if (!existsSync(base)) {
      return {};
    }
    return Object.fromEntries(
      readdirSync(base, { recursive: true, encoding: "utf8" })
        .filter((name) => !name.startsWith(".cevarr-recycled") && statSync(path.join(base, name)).isFile())
        .map((name) => [name, readFileSync(path.join(base, name), "utf8")]),
    );
  }

  async function mislabelled(mode: Mode = "hardlink"): Promise<string> {
    await run(source({ "Harbour.S01E05.mkv": "really six" }), { mode });
    const [row] = rows();
    if (row === undefined) {
      throw new Error("nothing was imported");
    }
    await relink(row.id, [six]);
    return row.path;
  }

  return { ...app, root, show, five, six, source, run, rows, relink, files: library, mislabelled };
}

function numbered(file: string, copy: number): string {
  const extension = path.extname(file);
  return `${file.slice(0, -extension.length)} (${String(copy)})${extension}`;
}

describe("an import and a file it does not cover", () => {
  test.each(["hardlink", "copy", "move"] as const)("keeps both files on %s", async (mode) => {
    const app = await boot();
    const taken = await app.mislabelled(mode);
    const from = app.source({ "Harbour.S01E05.mkv": "five" });

    const result = await app.run(from, { mode });

    const added = numbered(taken, 2);
    expect(result.files.map((file) => file.path)).toEqual([added]);
    expect(readFileSync(taken, "utf8")).toBe("really six");
    expect(readFileSync(added, "utf8")).toBe("five");
    expect(existsSync(from.files[0] ?? "")).toBe(mode !== "move");
    expect(app.rows().map((row) => [row.path, row.episodes, row.byHand])).toEqual([
      [taken, String(app.six), 1],
      [added, String(app.five), 0],
    ]);
    expect(Object.keys(app.files())).toHaveLength(2);
  });

  test("replaces the first file of the episode on the next import, not the other one", async () => {
    const app = await boot();
    const taken = await app.mislabelled();
    await app.run(app.source({ "Harbour.S01E05.mkv": "five" }));
    await app.relink(app.rows()[1]?.id ?? 0, [app.five]);

    await app.run(app.source({ "Harbour.S01E05.mkv": "five again" }));

    expect(readFileSync(taken, "utf8")).toBe("really six");
    expect(readFileSync(numbered(taken, 2), "utf8")).toBe("five again");
    expect(app.rows().map((row) => [row.path, row.episodes, row.byHand])).toEqual([
      [taken, String(app.six), 1],
      [numbered(taken, 2), String(app.five), 0],
    ]);
    expect(Object.keys(app.files())).toHaveLength(2);
  });

  test("does not compare the new file with the one it keeps", async () => {
    const app = await boot();
    await app.mislabelled();
    app.db.query("UPDATE media_files SET quality = '2160p BluRay'").run();

    const result = await app.run(app.source({ "Harbour.S01E05.720p.HDTV.mkv": "small" }));

    expect(result.files).toHaveLength(1);
    expect(result.leftOut).toBe(0);
  });

  test("keeps a file that holds no episode", async () => {
    const app = await boot();
    await app.run(app.source({ "Harbour.S01E05.mkv": "a trailer" }));
    const [row] = app.rows();
    await app.relink(row?.id ?? 0, []);

    await app.run(app.source({ "Harbour.S01E05.mkv": "five" }));

    expect(readFileSync(row?.path ?? "", "utf8")).toBe("a trailer");
    expect(app.rows()).toHaveLength(2);
  });

  test.each(["hardlink", "copy", "move"] as const)("keeps a file on disk that has no row on %s", async (mode) => {
    const app = await boot();
    await app.run(app.source({ "Harbour.S01E05.mkv": "unknown" }));
    const [row] = app.rows();
    app.db.query("DELETE FROM episode_files").run();
    app.db.query("DELETE FROM media_files").run();

    await app.run(app.source({ "Harbour.S01E05.mkv": "five" }), { mode });

    expect(readFileSync(row?.path ?? "", "utf8")).toBe("unknown");
    expect(readFileSync(numbered(row?.path ?? "", 2), "utf8")).toBe("five");
  });

  test("keeps a file at another path whose name adds an episode", async () => {
    const app = await boot();
    const other = path.join(app.root, "library", "Harbour.S01E05E06.mkv");
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(other, "both");
    app.addFile(app.show, "Harbour.S01E05E06.mkv", { episodes: [app.five], path: other });

    await app.run(app.source({ "Harbour.S01E05.mkv": "five" }));

    expect(readFileSync(other, "utf8")).toBe("both");
    expect(app.rows()).toHaveLength(2);
  });

  test.each(["hardlink", "copy", "move"] as const)(
    "leaves everything as it was when a placement fails on %s",
    async (mode) => {
      const app = await boot();
      const taken = await app.mislabelled();
      const before = app.rows();
      const from = app.source({
        "Harbour.S01E05.mkv": "five",
        "Harbour.S01E06.mkv": "new six",
      });
      const failing: ImportFs = {
        ...realFs,
        rename: (oldPath, newPath) => {
          if (newPath.includes("S01E06")) {
            throw new Error("disk full");
          }
          renameSync(oldPath, newPath);
        },
      };

      await expect(app.run(from, { mode, fs: failing })).rejects.toThrow("Failed to");

      expect(app.files()).toEqual({
        [path.relative(path.join(app.root, "library"), taken)]: "really six",
      });
      expect(from.files.map((file) => readFileSync(file, "utf8"))).toEqual(["five", "new six"]);
      expect(app.rows()).toEqual(before);
    },
  );

  test.each(["hardlink", "copy", "move"] as const)(
    "gives replaced files and their replacements back when a later one fails on %s",
    async (mode) => {
      const app = await boot();
      await app.run(app.source({ "Harbour.S01E05.mkv": "old five", "Harbour.S01E06.mkv": "old six" }));
      const files = app.files();
      const before = app.rows();
      const from = app.source({ "Harbour.S01E05.mkv": "new five", "Harbour.S01E06.mkv": "new six" });
      let placed = 0;
      const failing: ImportFs = {
        ...realFs,
        rename: (oldPath, newPath) => {
          placed += 1;
          if (placed === 2) {
            throw new Error("disk full");
          }
          renameSync(oldPath, newPath);
        },
      };

      await expect(app.run(from, { mode, fs: failing })).rejects.toThrow("Failed to");

      expect(app.files()).toEqual(files);
      expect(from.files.map((file) => readFileSync(file, "utf8"))).toEqual(["new five", "new six"]);
      expect(app.rows()).toEqual(before);
    },
  );
});

test.each([
  ["Harbour - S01E05 (2).mkv", [5]],
  ["Harbour - S01E05-E06 (2).mkv", [5, 6]],
  ["Harbour - S01E05 - Low Tide (12).mkv", [5]],
] as const)("a numbered copy still names its episodes: %s", (name, episodes) => {
  expect(namedEpisodes(name)).toEqual({ season: 1, episodes: [...episodes] });
});
