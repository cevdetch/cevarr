import { toLanguageCode, toLanguageCodeByName } from "../languages";
import { ORIGINAL_LANGUAGE } from "./audio-standing";
import type { ReleaseAudio } from "./release-audio";
import type {
  CustomFormat,
  CustomFormatCondition,
  CustomFormatOperator,
  ParsedRelease,
  QualityProfileFormatScore,
} from "./types";

const FIELD_SET: ReadonlySet<string> = new Set([
  "resolution",
  "source",
  "codec",
  "hdr",
  "language",
  "audioLanguage",
  "releaseGroup",
  "proper",
  "repack",
  "title",
]);

const OPERATOR_SET: ReadonlySet<string> = new Set(["is", "isNot", "contains", "notContains", "matches", "notMatches"]);

/** Holds when the release does not have the value. */
const NEGATIVE: ReadonlySet<CustomFormatOperator> = new Set(["isNot", "notContains", "notMatches"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isCustomFormatCondition(value: unknown): value is CustomFormatCondition {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.field === "string" &&
    FIELD_SET.has(value.field) &&
    typeof value.operator === "string" &&
    OPERATOR_SET.has(value.operator) &&
    typeof value.value === "string" &&
    (value.optional === undefined || typeof value.optional === "boolean")
  );
}

/** Parse stored conditions; returns null when the payload is not a valid condition list. */
export function parseCustomFormatConditions(value: unknown): readonly CustomFormatCondition[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const conditions: CustomFormatCondition[] = [];
  for (const item of value) {
    if (!isCustomFormatCondition(item)) {
      return null;
    }
    conditions.push({
      field: item.field,
      operator: item.operator,
      value: item.value,
      ...(item.optional === true ? { optional: true } : {}),
    });
  }
  return conditions;
}

const patterns = new Map<string, RegExp | null>();
const PATTERN_LIMIT = 5000;

function compile(source: string): RegExp | null {
  for (const flags of ["iu", "i"]) {
    try {
      return new RegExp(source, flags);
    } catch {
      // Without "u", escapes that mean nothing are allowed, as they are in Radarr and Sonarr.
    }
  }
  return null;
}

/** Null when it cannot be read. An imported format can hold a hundred, tried on every release. */
export function readPattern(source: string): RegExp | null {
  const known = patterns.get(source);
  if (known !== undefined) {
    return known;
  }
  if (patterns.size >= PATTERN_LIMIT) {
    patterns.clear();
  }
  const pattern = compile(source);
  patterns.set(source, pattern);
  return pattern;
}

function languageCode(name: string): string | null {
  const wanted = name.trim();
  if (wanted.toLowerCase() === ORIGINAL_LANGUAGE) {
    return ORIGINAL_LANGUAGE;
  }
  return (toLanguageCodeByName(wanted) ?? toLanguageCode(wanted))?.split("-")[0] ?? null;
}

/** Whether a language can be heard; null when the release name leaves that open. */
function isHeard(audio: ReleaseAudio, wanted: string, original: string | null): boolean | null {
  const code = wanted === ORIGINAL_LANGUAGE ? original : wanted;
  if (code !== null && audio.languages.includes(code)) {
    return true;
  }
  // Releases name a language when it is not the original one.
  const unmarked = audio.languages.length === 0 && !audio.dubbed;
  if ((unmarked || audio.multi) && (wanted === ORIGINAL_LANGUAGE || code === original)) {
    return true;
  }
  const open = audio.multi || code === null || (unmarked ? original === null : audio.languages.length === 0);
  return open ? null : false;
}

function audioMatches(
  parsed: ParsedRelease,
  { operator, value }: CustomFormatCondition,
  original: string | null,
): boolean {
  const wanted = languageCode(value);
  const heard = wanted === null ? null : isHeard(parsed.audio, wanted, original);
  return heard === !NEGATIVE.has(operator);
}

function fieldValue(
  parsed: ParsedRelease,
  field: Exclude<CustomFormatCondition["field"], "audioLanguage">,
): string | null {
  switch (field) {
    case "resolution": {
      return parsed.resolution;
    }
    case "source": {
      return parsed.source;
    }
    case "codec": {
      return parsed.codec;
    }
    case "hdr": {
      return parsed.hdr;
    }
    case "language": {
      return parsed.language;
    }
    case "releaseGroup": {
      return parsed.releaseGroup;
    }
    case "proper": {
      return parsed.proper ? "true" : "false";
    }
    case "repack": {
      return parsed.repack ? "true" : "false";
    }
    case "title": {
      return parsed.title;
    }
    default: {
      return null;
    }
  }
}

function matchesValue(actual: string | null, operator: CustomFormatOperator, expected: string): boolean {
  const want = expected.trim();
  if (operator === "matches" || operator === "notMatches") {
    const pattern = want === "" ? null : readPattern(want);
    return pattern?.test(actual ?? "") === (operator === "matches");
  }
  if (actual === null) {
    return operator === "isNot" || operator === "notContains" ? want !== "" : want === "";
  }
  const haystack = actual.toLowerCase();
  const needle = want.toLowerCase();
  switch (operator) {
    case "is": {
      return haystack === needle;
    }
    case "isNot": {
      return haystack !== needle;
    }
    case "contains": {
      return needle !== "" && haystack.includes(needle);
    }
    case "notContains": {
      return needle === "" || !haystack.includes(needle);
    }
    default: {
      return false;
    }
  }
}

/** `original` is the original language of the item, null when unknown. */
export function conditionMatches(
  parsed: ParsedRelease,
  condition: CustomFormatCondition,
  original: string | null = null,
): boolean {
  const { field, operator, value } = condition;
  return field === "audioLanguage"
    ? audioMatches(parsed, condition, original)
    : matchesValue(fieldValue(parsed, field), operator, value);
}

/**
 * A format matches when every condition holds, and of the optional ones at least
 * one for each field they are on. A format with no conditions never matches.
 */
export function formatMatches(
  parsed: ParsedRelease,
  { conditions }: Pick<CustomFormat, "conditions">,
  original: string | null = null,
): boolean {
  const open = new Set<string>();
  const met = new Set<string>();
  for (const condition of conditions) {
    const holds = conditionMatches(parsed, condition, original);
    if (condition.optional === true) {
      (holds ? met : open).add(condition.field);
    } else if (!holds) {
      return false;
    }
  }
  return conditions.length > 0 && [...open].every((field) => met.has(field));
}

export interface FormatScoreResult {
  readonly score: number;
  readonly matched: readonly string[];
  /** The first format that refuses the release. */
  readonly refusedBy: string | null;
}

/**
 * Score a parsed release against a profile's format scores. Each entry
 * carries its format's conditions, so no separate lookup is needed.
 */
export function scoreCustomFormats(
  parsed: ParsedRelease,
  scores: readonly QualityProfileFormatScore[],
  original: string | null = null,
): FormatScoreResult {
  let score = 0;
  let refusedBy: string | null = null;
  const matched: string[] = [];
  for (const entry of scores) {
    const refuses = entry.refuses === true;
    if ((entry.score === 0 && !refuses) || !formatMatches(parsed, entry, original)) {
      continue;
    }
    score += entry.score;
    matched.push(entry.name);
    if (refuses) {
      refusedBy ??= entry.name;
    }
  }
  return { score, matched, refusedBy };
}
