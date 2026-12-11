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
  "releaseGroup",
  "proper",
  "repack",
  "title",
]);

const OPERATOR_SET: ReadonlySet<string> = new Set([
  "is",
  "isNot",
  "contains",
  "notContains",
  "matches",
]);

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
    typeof value.value === "string"
  );
}

/** Parse stored conditions; returns null when the payload is not a valid condition list. */
export function parseCustomFormatConditions(
  value: unknown,
): readonly CustomFormatCondition[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const conditions: CustomFormatCondition[] = [];
  for (const item of value) {
    if (!isCustomFormatCondition(item)) {
      return null;
    }
    conditions.push({ field: item.field, operator: item.operator, value: item.value });
  }
  return conditions;
}

export const CUSTOM_FORMAT_FIELDS = [
  "resolution",
  "source",
  "codec",
  "hdr",
  "language",
  "releaseGroup",
  "proper",
  "repack",
  "title",
] as const;

export const CUSTOM_FORMAT_OPERATORS = [
  "is",
  "isNot",
  "contains",
  "notContains",
  "matches",
] as const;

function fieldValue(parsed: ParsedRelease, field: CustomFormatCondition["field"]): string | null {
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

function matchesValue(
  actual: string | null,
  operator: CustomFormatOperator,
  expected: string,
): boolean {
  const want = expected.trim();
  if (operator === "matches") {
    if (want === "") {
      return false;
    }
    let pattern: RegExp;
    try {
      pattern = new RegExp(want, "iu");
    } catch {
      return false;
    }
    return pattern.test(actual ?? "");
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

export function conditionMatches(parsed: ParsedRelease, condition: CustomFormatCondition): boolean {
  return matchesValue(fieldValue(parsed, condition.field), condition.operator, condition.value);
}

/** A format matches when every condition holds; a format with no conditions never matches. */
export function formatMatches(
  parsed: ParsedRelease,
  format: Pick<CustomFormat, "conditions">,
): boolean {
  if (format.conditions.length === 0) {
    return false;
  }
  return format.conditions.every((condition) => conditionMatches(parsed, condition));
}

export interface FormatScoreResult {
  readonly score: number;
  readonly matched: readonly string[];
}

/**
 * Score a parsed release against a profile's format scores. Each entry
 * carries its format's conditions, so no separate lookup is needed.
 */
export function scoreCustomFormats(
  parsed: ParsedRelease,
  scores: readonly QualityProfileFormatScore[],
): FormatScoreResult {
  let score = 0;
  const matched: string[] = [];
  for (const entry of scores) {
    if (entry.score === 0) {
      continue;
    }
    if (formatMatches(parsed, entry)) {
      score += entry.score;
      matched.push(entry.name);
    }
  }
  return { score, matched };
}
