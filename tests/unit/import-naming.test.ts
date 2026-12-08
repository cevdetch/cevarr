import { describe, expect, test } from "bun:test";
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
    expect(name).toBe("TheMatrix (1999)/TheMatrix (1999) - 1080pWEB-DL.mkv");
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
    expect(name).toBe("TheOffice/Season 1/TheOffice - SE - Pilot.mkv");
  });

  test("tv template unassigned season", () => {
    const tvItem = { ...item, module: "tv", title: "The Office", year: null };
    const name = renderName({
      item: tvItem,
      module: "tv",
      quality: "1080p WEB-DL",
      extension: "mkv",
    });
    expect(name).toBe("TheOffice/Season 0/TheOffice - SE - untitled.mkv");
  });

  test("sanitizes illegal characters", () => {
    expect(sanitizeComponent("The/Matrix:1999")).toBe("The/Matrix1999");
    expect(sanitizeComponent("The Matrix")).toBe("TheMatrix");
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
    expect(name).toBe("TheMatrix/TheMatrix.mp4");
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
