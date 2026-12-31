import { languageName } from "../languages";
import { readPattern } from "./formats";
import type { CustomFormatCondition } from "./types";

/** Radarr and Sonarr number the sources and languages in a format differently. */
export type FormatOrigin = "radarr" | "sonarr";

export interface ReadFormat {
  readonly name: string;
  readonly conditions: readonly CustomFormatCondition[];
  /** The score the guide suggests, null when the file has none. */
  readonly score: number | null;
}

export interface LeftOutFormat {
  readonly name: string;
  readonly reason: string;
}

export interface FormatReading {
  readonly formats: readonly ReadFormat[];
  readonly leftOut: readonly LeftOutFormat[];
}

interface Specification {
  readonly implementation: string;
  readonly negate: boolean;
  readonly required: boolean;
  readonly value: unknown;
  /** Any language but the one named. */
  readonly except: boolean;
}

type Condition = Pick<CustomFormatCondition, "field" | "operator" | "value">;

/** Why a format cannot be read, in words for the page. */
class UnreadableFormatError extends Error {
  public override readonly name = "UnreadableFormatError";
}

const DVD = ["DVD", "DVDRip", "DVD-R"];
const WEB = ["WEB-DL", "WEB"];
const SOURCES: Readonly<Record<FormatOrigin, Readonly<Record<number, readonly string[]>>>> = {
  radarr: {
    1: ["CAM"],
    2: ["TELESYNC"],
    3: ["TELECINE"],
    4: ["WORKPRINT"],
    5: DVD,
    6: ["HDTV", "SDTV", "Raw-HD"],
    7: WEB,
    8: ["WEB-Rip"],
    9: ["BluRay", "REMUX", "BR-DISK"],
  },
  sonarr: {
    1: ["HDTV", "SDTV"],
    2: ["Raw-HD"],
    3: WEB,
    4: ["WEB-Rip"],
    5: DVD,
    6: ["BluRay", "BR-DISK"],
    7: ["REMUX"],
  },
};

/** The kind of a quality, which only Radarr keeps apart from its source. */
const MODIFIERS: Readonly<Record<number, readonly string[]>> = {
  1: ["REGIONAL"],
  2: ["SCREENER"],
  3: ["Raw-HD"],
  4: ["BR-DISK"],
  5: ["REMUX"],
};

/** Languages by number, as both count them up to Czech. */
const SHARED_LANGUAGES = "en fr es de it da nl ja is zh ru pl vi sv no fi tr pt nl el ko hu he lt cs".split(" ");
const LANGUAGES: Readonly<Record<FormatOrigin, Readonly<Record<number, string>>>> = {
  radarr: {
    26: "hi",
    27: "ro",
    28: "th",
    29: "bg",
    30: "pt",
    31: "ar",
    32: "uk",
    33: "fa",
    37: "es",
    43: "ta",
    45: "te",
  },
  sonarr: { 26: "ar", 27: "hi", 28: "bg", 30: "uk", 32: "th", 33: "pt", 34: "es", 35: "ro", 37: "fa", 43: "ta" },
};
const ORIGINAL = -2;

/** What Cevarr does not look at, by the kind of condition. */
const UNKNOWN_KINDS: Readonly<Record<string, string>> = {
  IndexerFlagSpecification: "a flag of the indexer",
  ReleaseTypeSpecification: "how many episodes a release holds",
  SizeSpecification: "the size",
  EditionSpecification: "the edition field",
  YearSpecification: "the year",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The guides write the fields as an object, the API of Radarr and Sonarr as a list. */
function fieldOf(fields: unknown, name: string): unknown {
  if (Array.isArray(fields)) {
    const entries: readonly unknown[] = fields;
    return entries.filter((entry) => isRecord(entry)).find((entry) => entry.name === name)?.value;
  }
  return isRecord(fields) ? fields[name] : undefined;
}

function readSpecification(value: unknown): Specification {
  if (!isRecord(value) || typeof value.implementation !== "string") {
    throw new UnreadableFormatError("One of its conditions has no kind.");
  }
  return {
    implementation: value.implementation,
    negate: value.negate === true,
    required: value.required === true,
    value: fieldOf(value.fields, "value"),
    except: fieldOf(value.fields, "exceptLanguage") === true,
  };
}

/**
 * Patterns are written for .NET, which knows two things JavaScript does not: "(?i)"
 * at the start, and a "]" that comes first in a class and so does not close it.
 */
function translated(pattern: string): string {
  let result = "";
  let inClass = false;
  const source = pattern.replace(/^\(\?i\)/u, "");
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    result += character;
    if (character === "\\") {
      index += 1;
      result += source.charAt(index);
    } else if (inClass) {
      inClass = character !== "]";
    } else if (character === "[") {
      inClass = true;
      if (source.charAt(index + 1) === "^") {
        index += 1;
        result += "^";
      }
      if (source.charAt(index + 1) === "]") {
        index += 1;
        result += String.raw`\]`;
      }
    }
  }
  return result;
}

function patternCondition(field: "title" | "releaseGroup", { value, negate }: Specification): Condition {
  const pattern = typeof value === "string" ? translated(value.trim()) : "";
  if (pattern === "" || readPattern(pattern) === null) {
    throw new UnreadableFormatError(`One of its patterns cannot be read: ${pattern === "" ? "it is empty" : pattern}`);
  }
  return { field, operator: negate ? "notMatches" : "matches", value: pattern };
}

function sourceCondition(names: readonly string[] | undefined, negate: boolean): Condition {
  const [first, ...others] = names ?? [];
  if (first === undefined) {
    throw new UnreadableFormatError("It asks for a source Cevarr does not know.");
  }
  if (others.length === 0) {
    return { field: "source", operator: negate ? "isNot" : "is", value: first };
  }
  return { field: "source", operator: negate ? "notMatches" : "matches", value: `^(${[first, ...others].join("|")})$` };
}

function languageCondition({ value, negate, except }: Specification, origin: FormatOrigin): Condition {
  const number = Number(value);
  const code = SHARED_LANGUAGES[number - 1] ?? LANGUAGES[origin][number];
  const name = number === ORIGINAL ? "Original" : languageName(code ?? "");
  if (name === null || except) {
    throw new UnreadableFormatError(
      except ? "It asks for any language but one." : "It asks for a language Cevarr does not know.",
    );
  }
  return { field: "audioLanguage", operator: negate ? "isNot" : "is", value: name };
}

function readCondition(specification: Specification, origin: FormatOrigin): Condition {
  const { implementation, value, negate } = specification;
  switch (implementation) {
    case "ReleaseTitleSpecification": {
      return patternCondition("title", specification);
    }
    case "ReleaseGroupSpecification": {
      return patternCondition("releaseGroup", specification);
    }
    case "SourceSpecification": {
      return sourceCondition(SOURCES[origin][Number(value)], negate);
    }
    case "QualityModifierSpecification": {
      return sourceCondition(MODIFIERS[Number(value)], negate);
    }
    case "ResolutionSpecification": {
      return { field: "resolution", operator: negate ? "isNot" : "is", value: `${String(Number(value))}p` };
    }
    case "LanguageSpecification": {
      return languageCondition(specification, origin);
    }
    default: {
      const what = UNKNOWN_KINDS[implementation] ?? `"${implementation}"`;
      throw new UnreadableFormatError(`It looks at ${what}, which custom formats here do not.`);
    }
  }
}

/**
 * In Radarr and Sonarr the conditions of one kind belong together: the required ones
 * have to hold, and without any, one of them is enough.
 */
function readConditions(specifications: readonly Specification[], origin: FormatOrigin): CustomFormatCondition[] {
  const kinds = Map.groupBy(specifications, ({ implementation }) => implementation);
  const optionalFields = new Set<string>();
  return [...kinds.values()].flatMap((kind) => {
    const required = kind.filter((specification) => specification.required);
    const conditions = (required.length > 0 ? required : kind).map((specification) =>
      readCondition(specification, origin),
    );
    const [first] = conditions;
    if (required.length > 0 || first === undefined || conditions.length === 1) {
      return conditions;
    }
    if (optionalFields.has(first.field)) {
      throw new UnreadableFormatError("It asks for one of several sources twice.");
    }
    optionalFields.add(first.field);
    return conditions.map((condition): CustomFormatCondition => Object.assign(condition, { optional: true }));
  });
}

function readFormat(value: Record<string, unknown>, name: string, origin: FormatOrigin): ReadFormat {
  const specifications: readonly unknown[] = Array.isArray(value.specifications) ? value.specifications : [];
  if (specifications.length === 0) {
    throw new UnreadableFormatError("It has no conditions.");
  }
  const suggested = isRecord(value.trash_scores) ? value.trash_scores.default : undefined;
  return {
    name,
    conditions: readConditions(
      specifications.map((specification) => readSpecification(specification)),
      origin,
    ),
    score: typeof suggested === "number" && Number.isFinite(suggested) ? Math.trunc(suggested) : null,
  };
}

/** Reads one custom format or a list of them, as TRaSH Guides, Radarr and Sonarr write them. */
export function readFormats(payload: unknown, origin: FormatOrigin): FormatReading {
  const entries: readonly unknown[] = Array.isArray(payload) ? payload : [payload];
  const formats: ReadFormat[] = [];
  const leftOut: LeftOutFormat[] = [];
  for (const entry of entries) {
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name.trim() : "";
    if (!isRecord(entry) || name === "") {
      leftOut.push({ name: "Without a name", reason: "This is not a custom format." });
      continue;
    }
    try {
      formats.push(readFormat(entry, name, origin));
    } catch (error) {
      if (!(error instanceof UnreadableFormatError)) {
        throw error;
      }
      leftOut.push({ name, reason: error.message });
    }
  }
  return { formats, leftOut };
}
