const DEFINITIONS = /^ {0,3}\[[^\]\n]+\]:.*$/gmu;
/** "([source][1])" and "([source](address))", which mean nothing without the link. */
const CITATIONS = /[ \t]*\(\[source\](?:\[[^\]\n]*\]|\([^)\n]*\))\)/giu;
const LINKS = /\[(?<words>[^\]\n]*)\](?:\((?:[^()\n]|\([^()\n]*\))*\)|\[[^\]\n]*\])/gu;
const RULES = /^[ \t]*(?<mark>[-*_])(?:[ \t]*\k<mark>){2,}[ \t]*$/gmu;
const LINE_MARKS = /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?)+/gmu;
const LIST_MARKS = /^[ \t]*[-*+][ \t]+/gmu;
/** Marks around words; those inside a name such as snake_case stay. */
const STRONG =
  /(?<![\p{L}\p{N}\\])(?<mark>\*\*|__)(?=\S)(?<words>.+?)(?<=[^\s\\])\k<mark>(?![\p{L}\p{N}])/gu;
const EMPHASIS =
  /(?<![\p{L}\p{N}\\*_])(?<mark>[*_])(?=[^\s*_])(?<words>.+?)(?<=[^\s\\*_])\k<mark>(?![\p{L}\p{N}*_])/gu;
const ESCAPES = /\\(?<mark>[\\`*_{}[\]()#+\-.!>])/gu;

/** A description of Open Library without its Markdown marks, paragraphs kept apart. */
export function plainText(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replaceAll(DEFINITIONS, "")
    .replaceAll(CITATIONS, "")
    .replaceAll(LINKS, "$<words>")
    .replaceAll(RULES, "")
    .replaceAll(LINE_MARKS, "")
    .replaceAll(LIST_MARKS, "\n")
    .replaceAll(STRONG, "$<words>")
    .replaceAll(EMPHASIS, "$<words>")
    .replaceAll(ESCAPES, "$<mark>")
    .replaceAll(/[ \t]+$/gmu, "")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
}
