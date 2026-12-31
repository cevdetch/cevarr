import { describe, expect, test } from "bun:test";
import { albumTrackName } from "../../src/core/import/album-name";
import { renderName, sanitizeComponent } from "../../src/core/import/naming";
import { parseRelease } from "../../src/core/releases/parser";

describe("naming", () => {
  const item = {
    id: 1,
    module: "movies" as const,
    type: "movie",
    title: "The Matrix",
    sortTitle: "Matrix, The",
    year: 1999,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "603",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
    originalLanguage: null,
    status: "wanted",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  test("movie template default", () => {
    const name = renderName({
      item,
      module: "movies",
      quality: "1080p WEB-DL",
      extension: "mkv",
    });
    expect(name).toBe("The Matrix (1999)/The Matrix (1999) - 1080p WEB-DL.mkv");
  });

  test("tv template default", () => {
    const tvItem = { ...item, module: "tv", title: "The Office", year: null };
    const name = renderName({
      item: tvItem,
      module: "tv",
      season: { seasonNumber: 1 },
      episode: { episodeNumber: 1, title: "Pilot" },
      quality: "1080p WEB-DL",
      extension: "mkv",
    });
    expect(name).toBe("The Office/Season 1/The Office - S01E01 - Pilot.mkv");
  });

  test("tv template unassigned season", () => {
    const tvItem = { ...item, module: "tv", title: "The Office", year: null };
    const name = renderName({
      item: tvItem,
      module: "tv",
      quality: "1080p WEB-DL",
      extension: "mkv",
    });
    expect(name).toBe("The Office/Season 0/The Office - S00E00 - untitled.mkv");
  });

  test("sanitizes illegal characters", () => {
    expect(sanitizeComponent("The/Matrix:1999")).toBe("The-Matrix1999");
    expect(sanitizeComponent("The Matrix")).toBe("The Matrix");
    expect(sanitizeComponent("CON")).toBe("_CON");
    expect(sanitizeComponent("...")).toBe("untitled");
    expect(sanitizeComponent("  spaced  ")).toBe("spaced");
  });

  test("uses custom template when provided", () => {
    const name = renderName({
      item,
      module: "movies",
      quality: "1080p",
      extension: "mp4",
      template: "{{title}}/{{title}}.{{ext}}",
    });
    expect(name).toBe("The Matrix/The Matrix.mp4");
  });

  test("albumTrackName handles single-disc, multi-disc, yearless and uppercase extension", () => {
    const album = { ...item, module: "music", type: "album", title: "Violator", year: 1990 };
    expect(
      albumTrackName({
        item: album,
        artist: "Depeche Mode",
        title: "Halo",
        disc: 1,
        discTotal: 1,
        track: 4,
        quality: "FLAC 16bit",
        extension: "FLAC",
      }),
    ).toBe("Depeche Mode/Violator (1990)/04 - Halo.flac");
    expect(
      albumTrackName({
        item: { ...album, year: null },
        artist: "Depeche Mode",
        title: "Halo",
        disc: 2,
        discTotal: 2,
        track: 1,
        quality: null,
        extension: "mp3",
      }),
    ).toBe("Depeche Mode/Violator/2-01 - Halo.mp3");
  });
});

describe("file selection", () => {
  test("parseRelease extracts season and episode", () => {
    const parsed = parseRelease("Show.Name.S01E02.1080p.BluRay");
    expect(parsed.season).toBe(1);
    expect(parsed.episode).toBe(2);
  });

  test("parseRelease movie quality", () => {
    const parsed = parseRelease("The.Matrix.1999.1080p.BluRay.x264");
    expect(parsed.resolution).toBe("1080p");
    expect(parsed.source).toBe("BluRay");
  });
});
