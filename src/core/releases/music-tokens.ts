export interface Token {
  readonly text: string;
  // What stood between the previous token and this one, brackets left out.
  readonly gap: string;
  readonly bracketed: boolean;
  // Which bracket block, so a block holding only a year can be told apart.
  readonly block: number;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  quot: '"',
  lt: "<",
  gt: ">",
  nbsp: " ",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  aelig: "æ",
  oslash: "ø",
  szlig: "ß",
};

const ENTITY = /&(?:#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/giu;

function decoded(entity: string): string {
  const body = entity.slice(1, -1).toLowerCase();
  if (!body.startsWith("#")) {
    const accented = /^(?<letter>[a-z])(?:acute|grave|circ|uml|tilde|cedil|ring)$/u.exec(body);
    return accented?.groups?.letter ?? ENTITIES[body] ?? entity;
  }
  const point = Number(body.startsWith("#x") ? `0${body.slice(1)}` : body.slice(1));
  return point <= 1_114_111 ? String.fromCodePoint(point) : entity;
}

// Indexers pass titles on with the page's HTML escapes still in them.
export function decodeEntities(value: string): string {
  return value.replaceAll(ENTITY, (entity) => decoded(entity));
}

// Letters that carry their mark as part of the shape, which NFKD leaves whole.
const LETTERS: Readonly<Record<string, string>> = {
  æ: "ae",
  ø: "o",
  œ: "oe",
  ß: "ss",
  ẞ: "SS",
  đ: "d",
  ł: "l",
  þ: "th",
  ð: "d",
  Æ: "Ae",
  Ø: "O",
  Œ: "Oe",
  Đ: "D",
  Ł: "L",
  Þ: "Th",
  Ð: "D",
};

export function spellOut(value: string): string {
  return value.replaceAll(/[æøœßẞđłþðÆØŒĐŁÞÐ]/gu, (letter) => LETTERS[letter] ?? letter);
}

export function fold(value: string): string {
  return spellOut(decodeEntities(value).normalize("NFKD"))
    .replaceAll(/\p{M}+/gu, "")
    .toLowerCase()
    .replaceAll("&", " and ");
}

const PIECE = /(?<word>[\p{L}\p{N}]+|[+÷×=]+)|(?<open>[([{【（])|(?<close>[)\]}】）])/gu;

export function tokenize(value: string): Token[] {
  const text = fold(value);
  const tokens: Token[] = [];
  let depth = 0;
  let block = 0;
  let end = 0;
  let gap = "";
  for (const match of text.matchAll(PIECE)) {
    const { word, open } = match.groups ?? {};
    gap += text.slice(end, match.index);
    end = match.index + match[0].length;
    if (word !== undefined) {
      tokens.push({ text: word, gap, bracketed: depth > 0, block });
      gap = "";
    } else if (open === undefined) {
      depth = Math.max(0, depth - 1);
    } else {
      depth += 1;
      block += 1;
    }
  }
  return tokens;
}

export function isYear(text: string): boolean {
  return /^(?:19|20)\d\d$/u.test(text);
}
