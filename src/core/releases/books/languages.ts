import { decodeEntities, fold } from "../music-tokens";
import { languageOf } from "../release-audio";
import { AUDIO_WORDS, EBOOK_WORDS, RELEASE_WORDS } from "./signs";
import type { Word } from "./words";

/** Names that release-audio does not know, as books carry them. */
const MORE_NAMES: Readonly<Record<string, string>> = {
  bangla: "bn",
  bengali: "bn",
  urdu: "ur",
  svensk: "sv",
  svenska: "sv",
  nederlands: "nl",
  francais: "fr",
  deutsche: "de",
  italiano: "it",
  romana: "ro",
  catalan: "ca",
};

/**
 * Words of one language that suggest it without naming it; they make a match
 * unsure rather than refuse it.
 */
const HINTS: Readonly<Record<string, string>> = {
  de: "hoerbuch horbuch hoerspiel horspiel deutschland roman",
  es: "novela trad traduccion",
  fr: "fr gratuit livre traduction augmentee",
  it: "narrato integrale edizione integrale",
  pl: "rok",
  pt: "edicao quadrinhos",
  sv: "ljudbok",
  tr: "kitap sesli cilt",
  ca: "epubcat",
};

const HINT_OF = new Map(
  Object.entries(HINTS).flatMap(([code, words]) => words.split(" ").map((word) => [word, code])),
);

export interface Languages {
  /** Codes of the languages named. */
  readonly named: readonly string[];
  readonly hinted: readonly string[];
  readonly multi: boolean;
  /** The words that are about languages, by position. */
  readonly positions: readonly number[];
}

/** Reads the languages among the words at the given positions. */
export function readLanguages(
  text: string,
  words: readonly Word[],
  positions: readonly number[],
): Languages {
  // Two-letter codes are words of titles too, so they count in capitals only.
  const capitals = new Set(text.match(/(?<![\p{L}\p{N}])\p{Lu}{2}(?![\p{L}\p{N}])/gu));
  const named = new Set<string>();
  const hinted = new Set<string>();
  const used: number[] = [];
  let multi = false;
  for (const position of positions) {
    const word = words[position]?.text ?? "";
    const short = word.length === 2 && capitals.has(word.toUpperCase());
    let code = MORE_NAMES[word] ?? null;
    if (short) {
      code = word === "ca" ? "ca" : languageOf(word.toUpperCase());
    } else if (word.length > 2) {
      code ??= languageOf(word);
    }
    const hint = HINT_OF.get(word);
    const many = word === "multi" || word === "multilingual";
    multi ||= many;
    if (code !== null) {
      named.add(code);
    }
    if (hint !== undefined) {
      hinted.add(hint);
    }
    if (code !== null || hint !== undefined || many) {
      used.push(position);
    }
  }
  return { named: [...named], hinted: [...hinted], multi, positions: used };
}

// A block's number stays on the words behind its closing bracket.
function shares(word: Word, other: Word | undefined): boolean {
  return other?.bracketed === true && other.block === word.block;
}

/** The words that are a two-letter language code alone in brackets, by position. */
export function codeTags(text: string, words: readonly Word[]): ReadonlySet<number> {
  const tags = words.flatMap((word, position) => {
    const alone =
      word.bracketed &&
      word.text.length === 2 &&
      !shares(word, words[position - 1]) &&
      !shares(word, words[position + 1]);
    return alone && readLanguages(text, words, [position]).named.length > 0 ? [position] : [];
  });
  return new Set(tags);
}

// Russian trackers write "[Narrator Name, year, format]".
function isTrackerTag(inside: string): boolean {
  const [name = "", ...rest] = inside.split(",").map((part) => part.trim());
  return (
    /^\p{L}[\p{L}.]*(?: +\p{L}[\p{L}.]*){1,2}$/u.test(name) &&
    rest.some((part) => /^(?:19|20)\d\d$/u.test(part)) &&
    rest.some((part) => {
      const format = part.toLowerCase();
      return AUDIO_WORDS.has(format) || EBOOK_WORDS.has(format);
    })
  );
}

/** Languages that the way a name is written suggests, whatever its words say. */
export function namingHints(title: string, text: string): string[] {
  const hints: string[] = [];
  if (
    [...text.matchAll(/\[(?<inside>[^[\]]*)\]/gu)].some((m) => isTrackerTag(m.groups?.inside ?? ""))
  ) {
    hints.push("ru");
  }
  // A dotted capital I or a dotless i in a format word is a Turkish keyboard.
  const turkish = decodeEntities(decodeEntities(title))
    .match(/[\p{L}\p{N}]*[İı][\p{L}\p{N}]*/gu)
    ?.some((word) => {
      const plain = fold(word.replaceAll("ı", "i"));
      return [EBOOK_WORDS, AUDIO_WORDS, RELEASE_WORDS].some((listed) => listed.has(plain));
    });
  if (turkish === true) {
    hints.push("tr");
  }
  // Spanish library uploads carry a catalogue number and a revision.
  if (/\[\d{2,6}\]/u.test(text) && /\(r\d+[. ]\d+\)/iu.test(text)) {
    hints.push("es");
  }
  return hints;
}
