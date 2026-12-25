/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { describe, expect, test } from "bun:test";
import { subtitleFromZip } from "../../../src/modules/subtitles/zip";
import type { WantedEpisode } from "../../../src/modules/subtitles/zip";
import { zipOf } from "../../fixtures/zip";
import type { ZipEntry } from "../../fixtures/zip";

const EPISODE: WantedEpisode = { season: 1, episode: 2 };

function read(bytes: Uint8Array, wanted: WantedEpisode | null = null): string {
  const result = subtitleFromZip(bytes, wanted);
  return result.ok ? new TextDecoder().decode(result.bytes) : `refused: ${result.reason}`;
}

describe("the subtitle of a zip file", () => {
  test.each([true, false])("is unpacked (stored: %p)", (stored) => {
    expect(read(zipOf([{ name: "Movie.srt", text: "Hello", stored }]))).toBe("Hello");
  });

  test("is found beside other files, dot files and __MACOSX", () => {
    const zip = zipOf([
      "readme.txt",
      "__MACOSX/a.srt",
      ".hidden.srt",
      "a/._Movie.srt",
      "Movie.SRT",
    ]);
    expect(read(zip)).toBe("Movie.SRT");
  });

  test("may have a path for a name, which is only compared", () => {
    expect(read(zipOf(["../../etc/Movie.srt"]))).toBe("../../etc/Movie.srt");
  });

  test.each([["Show.srt"], ["Show.S01E02.srt"], ["Show.S01E01-E02.srt"], ["Show.S01.srt"]])(
    "serves the episode alone as %p",
    (name) => {
      expect(read(zipOf([name]), EPISODE)).toBe(name);
    },
  );

  test.each([["Show.S01E03.srt"], ["Show.S02E02.srt"]])("is not %p for another episode", (name) => {
    expect(read(zipOf([name]), EPISODE)).toStartWith("refused");
  });

  test("is the one of a pack that names the episode", () => {
    const zip = zipOf(["Show.S01E01.srt", "Show.S01E02.srt", "Show.S02E02.srt"]);
    expect(read(zip, EPISODE)).toBe("Show.S01E02.srt");
  });

  test.each([
    [["a.srt", "b.srt"], null],
    [["Show.S01E01.srt", "Show.S01E03.srt"], EPISODE],
    [["Show.S01E02.a.srt", "Show.S01E02.b.srt"], EPISODE],
    [["readme.txt"], null],
  ])("is refused when %p does not single one out", (names, wanted) => {
    expect(read(zipOf(names), wanted)).toStartWith("refused");
  });
});

describe("a hostile zip file", () => {
  const big = "x".repeat(10_000);
  const bad: readonly (readonly [string, ZipEntry])[] = [
    ["declares too small a size", { name: "a.srt", text: big, declaredSize: 10 }],
    ["declares too small a size, stored", { name: "a.srt", declaredSize: 1, stored: true }],
    ["declares over 5 MiB", { name: "a.srt", declaredSize: 6 * 1024 * 1024 }],
    ["unpacks to nothing it declares", { name: "a.srt", text: big, declaredSize: 0 }],
    ["is encrypted", { name: "a.srt", flags: 1 }],
    ["has an unknown method", { name: "a.srt", method: 99 }],
    ["uses zip64", { name: "a.srt", declaredSize: 0xff_ff_ff_ff }],
  ];

  test.each(bad)("is refused when it %s", (_, entry) => {
    expect(read(zipOf([entry]))).toStartWith("refused");
  });

  test("is refused over 500 entries", () => {
    const names = Array.from({ length: 500 }, (_, index) => `${index}.txt`);
    const most = [...names.slice(1), "a.srt"];
    const over = [...names, "a.srt"];
    expect(read(zipOf(most))).toBe("a.srt");
    expect(read(zipOf(over))).toBe("refused: The zip file has too many entries");
  });

  test("is refused when cut off anywhere, or when no zip at all", () => {
    const zip = zipOf(["a.srt"]);
    for (const length of [0, 10, 40, zip.length - 1]) {
      expect(read(zip.subarray(0, length))).toStartWith("refused");
    }
    const page = new TextEncoder().encode("<html></html>".repeat(5));
    expect(read(page)).toStartWith("refused");
  });

  test("is refused when its directory points outside it", () => {
    const zip = zipOf(["a.srt"]);
    new DataView(zip.buffer).setUint32(zip.length - 6, 100_000, true);
    expect(read(zip)).toStartWith("refused");
  });
});
