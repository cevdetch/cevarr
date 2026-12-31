import type { CustomFormatCondition } from "../core/releases/types";

type Field = CustomFormatCondition["field"];
type Operator = CustomFormatCondition["operator"];

export const FIELD_WORDS: Readonly<Record<Field, string>> = {
  resolution: "Resolution",
  source: "Source",
  codec: "Codec",
  hdr: "HDR",
  language: "Language named first",
  audioLanguage: "Audio language",
  releaseGroup: "Release group",
  proper: "Proper (true/false)",
  repack: "Repack (true/false)",
  title: "Title",
};

export const OPERATOR_WORDS: Readonly<Record<Operator, string>> = {
  is: "is",
  isNot: "is not",
  contains: "contains",
  notContains: "does not contain",
  matches: "matches regex",
  notMatches: "does not match regex",
};

/** Longest value shown in a list, and how many of one group. */
const VALUE_LIMIT = 48;
const GROUP_LIMIT = 4;

/** "^(NTb)$" is a name written as a pattern. */
const WHOLE_NAME = /^\^\((?<name>[\w|-]+)\)\$$/u;

function shown({ operator, value }: CustomFormatCondition): string {
  const name = operator === "matches" || operator === "notMatches" ? WHOLE_NAME.exec(value)?.groups?.name : undefined;
  const text = name?.replaceAll("|", " or ") ?? value;
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text;
}

function fieldWord(field: Field): string {
  return FIELD_WORDS[field].replace(" (true/false)", "");
}

function one(condition: CustomFormatCondition): string {
  const { field, operator, value } = condition;
  const isName = WHOLE_NAME.test(value);
  const positive = operator === "matches" && isName ? "is" : OPERATOR_WORDS[operator];
  return `${fieldWord(field)} ${operator === "notMatches" && isName ? "is not" : positive} ${shown(condition)}`;
}

/** The conditions in a line each; the optional ones of a field share one. */
export function conditionLines(conditions: readonly CustomFormatCondition[]): readonly string[] {
  const optional = Map.groupBy(
    conditions.filter((condition) => condition.optional === true),
    ({ field }) => field,
  );
  return [
    ...conditions.filter((condition) => condition.optional !== true).map((condition) => one(condition)),
    ...[...optional].map(([field, group]) => {
      const more = group.length - GROUP_LIMIT;
      const names = group.slice(0, GROUP_LIMIT).map((condition) => {
        const isNegative = ["isNot", "notContains", "notMatches"].includes(condition.operator);
        return `${isNegative ? "not " : ""}${shown(condition)}`;
      });
      return `${fieldWord(field)}, one of: ${names.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
    }),
  ];
}
