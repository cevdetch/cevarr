import { describe, expect, test } from "bun:test";
import { formatMatches, parseRelease } from "../../src/core/releases";
import { readFormats } from "../../src/core/releases/format-import";
import type { FormatOrigin, ReadFormat } from "../../src/core/releases/format-import";

interface Part {
  readonly kind: string;
  readonly value: unknown;
  readonly negate?: boolean;
  readonly required?: boolean;
}

function written(name: string, parts: readonly Part[], more: object = {}): object {
  return {
    ...more,
    name,
    specifications: parts.map(({ kind, value, negate = false, required = false }) => ({
      name: kind,
      implementation: `${kind}Specification`,
      negate,
      required,
      fields: { value },
    })),
  };
}

function read(parts: readonly Part[], origin: FormatOrigin = "radarr"): ReadFormat {
  const { formats, leftOut } = readFormats(written("Test", parts), origin);
  const [format] = formats;
  if (format === undefined) {
    throw new Error(leftOut[0]?.reason);
  }
  return format;
}

function matches(format: ReadFormat, title: string, original: string | null = "en"): boolean {
  return formatMatches(parseRelease(title), format, original);
}

function reasonOf(parts: readonly Part[]): string | undefined {
  return readFormats(written("Test", parts), "radarr").leftOut[0]?.reason;
}

const ofSource = (value: number, origin: FormatOrigin): ReadFormat => read([{ kind: "Source", value }], origin);

const languageRead = (origin: FormatOrigin): unknown =>
  read([{ kind: "Language", value: 26 }], origin).conditions[0]?.value;

test("a list of groups needs one of them, next to a required source", () => {
  const tier = read([
    { kind: "QualityModifier", value: 5, required: true },
    { kind: "ReleaseGroup", value: "^(AAA)$" },
    { kind: "ReleaseGroup", value: "^(BBB)$" },
  ]);
  expect(matches(tier, "Film.2020.1080p.BluRay.REMUX.AVC-BBB")).toBe(true);
  expect(matches(tier, "Film.2020.1080p.BluRay.REMUX.AVC-CCC")).toBe(false);
  expect(matches(tier, "Film.2020.1080p.BluRay.x264-BBB")).toBe(false);
});

test("next to a required condition of the same kind the others do not count", () => {
  const format = read([
    { kind: "ReleaseTitle", value: "\\bIMAX\\b", required: true },
    { kind: "ReleaseTitle", value: "\\bHybrid\\b" },
    { kind: "ReleaseTitle", value: "\\bNF\\b", required: true, negate: true },
  ]);
  expect(format.conditions).toHaveLength(2);
  expect(matches(format, "Film.2020.IMAX.1080p.WEB-DL-A")).toBe(true);
  expect(matches(format, "Film.2020.IMAX.1080p.NF.WEB-DL-A")).toBe(false);
});

test("sources and languages are numbered by the application the format is for", () => {
  const web = "Show.S01E01.1080p.WEB-DL-A";
  const remux = "Show.S01E01.1080p.BluRay.REMUX-A";
  expect(matches(ofSource(7, "radarr"), web)).toBe(true);
  expect(matches(ofSource(7, "sonarr"), web)).toBe(false);
  expect(matches(ofSource(7, "sonarr"), remux)).toBe(true);
  expect(matches(ofSource(9, "radarr"), remux)).toBe(true);
  expect(matches(ofSource(6, "sonarr"), remux)).toBe(false);

  expect(languageRead("radarr")).toBe("Hindi");
  expect(languageRead("sonarr")).toBe("Arabic");
});

test("a dub is told from the original", () => {
  const dubbed = read([{ kind: "Language", value: -2, negate: true, required: true }]);
  expect(matches(dubbed, "Film.2020.GERMAN.1080p.WEB-DL-A")).toBe(true);
  expect(matches(dubbed, "Film.2020.1080p.WEB-DL-A")).toBe(false);
  expect(matches(dubbed, "Film.2020.1080p.WEB-DL-A", null)).toBe(false);
});

describe("patterns written for .NET", () => {
  test.each([
    [String.raw`(?i)\bdual\b`, "Film.2020.DUAL.1080p.WEB-DL-A"],
    ["[([]dual[])]", "Film.2020.[Dual].1080p.WEB-DL-A"],
    [String.raw`\bdon\'t\b`, "I.Don't.2020.1080p.WEB-DL-A"],
    [String.raw`[^]]dual[\]]`, "Film.2020.xdual].1080p.WEB-DL-A"],
  ])("%s", (value, title) => {
    const format = read([{ kind: "ReleaseTitle", value }]);
    expect(matches(format, title)).toBe(true);
    expect(matches(format, "Film.2020.1080p.WEB-DL-A")).toBe(false);
  });
});

test("the suggested score is read, and a list and the fields of an export", () => {
  const { formats, leftOut } = readFormats(
    [
      written("Good", [{ kind: "Resolution", value: 2160 }], { trash_scores: { default: 1750, german: 5 } }),
      {
        name: "Exported",
        specifications: [
          { implementation: "ResolutionSpecification", fields: [{ order: 0, name: "value", value: 1080 }] },
        ],
      },
    ],
    "radarr",
  );
  expect(leftOut).toEqual([]);
  expect(formats).toEqual([
    { name: "Good", score: 1750, conditions: [{ field: "resolution", operator: "is", value: "2160p" }] },
    { name: "Exported", score: null, conditions: [{ field: "resolution", operator: "is", value: "1080p" }] },
  ]);
});

test("a format that would match too much without one of its conditions is left out", () => {
  const title: Part = { kind: "ReleaseTitle", value: "x" };
  expect(reasonOf([title, { kind: "IndexerFlag", value: 1 }])).toContain("a flag of the indexer");
  expect(reasonOf([title, { kind: "Unheard", value: 1 }])).toContain('"UnheardSpecification"');
  expect(reasonOf([{ kind: "ReleaseTitle", value: "(open" }])).toContain("(open");
  expect(reasonOf([{ kind: "Source", value: 99 }])).toContain("a source Cevarr does not know");
  expect(reasonOf([{ kind: "Language", value: 9999 }])).toContain("a language Cevarr does not know");
  expect(reasonOf([])).toBe("It has no conditions.");
  for (const payload of [null, 5, "text", {}, { name: "" }]) {
    expect(readFormats(payload, "radarr").leftOut).toHaveLength(1);
  }
});
