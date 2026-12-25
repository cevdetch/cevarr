import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger } from "../../../src/core/logging";
import { readReleaseFiles } from "../../../src/modules/subtitles/release-files";
import type { ImportedVideo } from "../../../src/modules/subtitles/release-files";
import { discardLogLine } from "../../fixtures/logs";

const directories: string[] = [];
const logger = createLogger({ level: "error", sink: discardLogLine });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const MOVIE = "Arrival.2020.1080p.WEB-DL.x264-GRP";

function video(mediaFileId: number, name: string, title = "Arrival"): ImportedVideo {
  return { mediaFileId, sourcePath: `/gone/${name}.mkv`, title, releaseName: name };
}

function download(files: readonly string[]): string {
  const folder = mkdtempSync(path.join(tmpdir(), "cevarr-release-files-"));
  directories.push(folder);
  for (const file of files) {
    mkdirSync(path.join(folder, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(folder, file), file);
  }
  return folder;
}

/** "video:language:variant" of everything read, sorted. */
function read(
  folder: string,
  videos: readonly ImportedVideo[] = [video(1, MOVIE)],
  languages: readonly string[] = ["en", "de", "fr", "pt-br", "hi"],
): string[] {
  const found = readReleaseFiles(folder, {
    videos,
    languages: languages.map((language) => ({ language, variant: "normal" as const })),
    logger,
  });
  return [...found]
    .flatMap(([id, { candidates }]) =>
      candidates.map((entry) => {
        const variant = `${entry.forced ? "forced" : ""}${entry.hearingImpaired ? "sdh" : ""}`;
        return `${String(id)}:${entry.language}:${variant}`;
      }),
    )
    .toSorted();
}

describe("language and kind", () => {
  test.each([
    ["Subs/2_English.srt", "1:en:"],
    ["English.SDH.srt", "1:en:sdh"],
    [`${MOVIE}.en.forced.srt`, "1:en:forced"],
    [`${MOVIE} [Brazilian.Portuguese].srt`, "1:pt-br:"],
    [`${MOVIE}.pt-BR.srt`, "1:pt-br:"],
    [`${MOVIE}.hi.srt`, "1:hi:"],
    [`${MOVIE}.en.hi.srt`, "1:en:sdh"],
    [`${MOVIE}(ger).SRT`, "1:de:"],
  ])("%s", (file, expected) => {
    expect(read(download([file]))).toEqual([expected]);
  });

  test.each([`${MOVIE}.srt`, "subtitle.srt", "The.French.Dispatch.srt", `${MOVIE}.en.ass`])(
    "%s states no language",
    (file) => {
      expect(read(download([file]))).toEqual([]);
    },
  );

  test("only what follows the video name counts", () => {
    const name = "The.French.Dispatch.2021";

    expect(read(download([`${name}.srt`]), [video(1, name)])).toEqual([]);
    expect(read(download([`${name}.de.srt`]), [video(1, name)])).toEqual(["1:de:"]);
  });

  test("a language nobody wants is left out", () => {
    expect(read(download(["Spanish.srt"]))).toEqual([]);
  });
});

describe("the video a file belongs to", () => {
  const first = "The.Show.S01E01.1080p.WEB-DL.x264-GRP";
  const second = "The.Show.S01E02.1080p.WEB-DL.x264-GRP";
  const videos = [video(1, first, "The Show"), video(2, second, "The Show")];

  test("by name, folder, or season and episode", () => {
    const folder = download([
      `${first}.en.srt`,
      `Subs/${second}/2_English.srt`,
      "Subs/the.show.s01e02.German.srt",
      "Subs/S01E01/French.srt",
    ]);

    expect(read(folder, videos)).toEqual(["1:en:", "1:fr:", "2:de:", "2:en:"]);
  });

  test("the only video does not take the files of other episodes", () => {
    const folder = download(["Subs/The.Show.S01E02.English.srt", "Subs/2_German.srt"]);

    expect(read(folder, videos.slice(0, 1))).toEqual(["1:de:"]);
  });

  test("another film in the download keeps its files", () => {
    const folder = download([
      "Film.One.2001.mkv",
      "Film.Two.2004.mkv",
      "Film.One.2001.en.srt",
      "Film.Two.2004.en.srt",
      "Subs/2_German.srt",
    ]);

    expect(read(folder, [video(1, "Film.One.2001", "Film One")])).toEqual(["1:en:"]);
  });

  test("a sample beside the only video changes nothing", () => {
    const folder = download([`${MOVIE}.mkv`, "Sample/sample.mkv", "Subs/2_German.srt"]);

    expect(read(folder)).toEqual(["1:de:"]);
  });

  test("nothing says which of several videos", () => {
    expect(read(download(["Subs/English.srt", "The.Show.S01E03.en.srt"]), videos)).toEqual([]);
  });
});

describe("what is not read", () => {
  test("samples and extras", () => {
    const folder = download([
      "Sample/English.srt",
      "Featurettes/English.srt",
      `${MOVIE}.sample.en.srt`,
    ]);

    expect(read(folder)).toEqual([]);
  });

  test("a single imported file, whose folder all downloads share", () => {
    const folder = download([`${MOVIE}.mkv`, `${MOVIE}.en.srt`]);

    expect(read(path.join(folder, `${MOVIE}.mkv`))).toEqual([]);
  });

  test("links and anything deeper than four levels", () => {
    const outside = download(["English.srt", "sub/German.srt"]);
    const folder = download(["a/b/c/French.srt", "a/b/c/d/English.srt"]);
    symlinkSync(path.join(outside, "English.srt"), path.join(folder, "English.srt"));
    symlinkSync(path.join(outside, "sub"), path.join(folder, "sub"));

    expect(read(folder)).toEqual(["1:fr:"]);
    symlinkSync(outside, path.join(folder, "linked"));
    expect(read(path.join(folder, "linked"))).toEqual([]);
  });

  test("a file over 5 MiB, and more than 50 MiB in all", () => {
    const names = Array.from({ length: 12 }, (_value, index) => `${String(index + 10)}_en.srt`);
    const folder = download([...names, "0_de.srt"]);
    for (const name of names) {
      truncateSync(path.join(folder, name), 5 * 1024 * 1024);
    }
    truncateSync(path.join(folder, "0_de.srt"), 5 * 1024 * 1024 + 1);

    expect(read(folder)).toEqual(Array.from({ length: 10 }, () => "1:en:"));
  });

  test("more than 200 files", () => {
    const names = Array.from({ length: 201 }, (_value, index) => `${String(index)}_en.srt`);

    expect(read(download(names))).toHaveLength(200);
  });
});
