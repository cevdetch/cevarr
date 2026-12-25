import { decodeEntities, fold, isYear, spellOut, tokenize } from "./music-tokens";
import type { Token } from "./music-tokens";

export { MUSIC_QUALITIES, musicQualityOf, parseMusicQuality } from "./music-quality";
export type { MeasuredAudio } from "./music-quality";
export { parseMusicRelease } from "./music-title";

export interface AlbumFacts {
  readonly title: string;
  // The credited name first, then aliases.
  readonly artistNames: readonly string[];
  readonly variousArtists: boolean;
  readonly year: number | null;
  readonly editionYears: readonly number[];
  readonly primaryType: string | null;
  readonly secondaryTypes: readonly string[];
  // Other albums of the artist.
  readonly otherTitles: readonly string[];
}

export interface MusicMatch {
  readonly matches: boolean;
  readonly reason: string | null;
  readonly yearFits: boolean;
}

function joined(name: string): string {
  return tokenize(name)
    .map((token) => token.text)
    .join("");
}

// The ways a name is written: "P!nk" as Pink, "The Cure" as Cure.
function spellings(name: string): string[] {
  const letters = name
    .replaceAll(/(?<=\p{L})!(?=\p{L})/gu, "i")
    .replaceAll(/\$(?=\p{L})|(?<=\p{L})\$/gu, "s");
  const bare = name.replace(/^the\s+(?!the$)/iu, "");
  return [...new Set([name, letters, bare].map((spelling) => joined(spelling)))].filter(
    (spelling) => spelling !== "",
  );
}

interface Span {
  readonly start: number;
  readonly end: number;
}

// Runs of whole tokens that spell the name, however it is split.
function occurrences(tokens: readonly Token[], name: string): Span[] {
  const spans: Span[] = [];
  let next = 0;
  for (let start = 0; start < tokens.length; start += 1) {
    let text = "";
    let end = start;
    while (end < tokens.length && text.length < name.length) {
      text += tokens[end]?.text ?? "";
      end += 1;
    }
    if (start >= next && text === name) {
      spans.push({ start, end });
      next = end;
    }
  }
  return spans;
}

function findAll(tokens: readonly Token[], names: readonly string[]): Span[] {
  return names.flatMap((name) => occurrences(tokens, name));
}

function apart(left: Span, right: Span): boolean {
  return left.end <= right.start || right.end <= left.start;
}

function covers(spans: readonly Span[], index: number): boolean {
  return spans.some((span) => index >= span.start && index < span.end);
}

interface Kind {
  readonly words: RegExp;
  readonly type: string | null;
  readonly reason: string;
}

const KINDS: readonly Kind[] = [
  {
    words: / (?:karaoke|originally performed|made famous|backing tracks?) /u,
    type: null,
    reason: "This is a karaoke version.",
  },
  { words: / (?:tribute|renditions?) /u, type: null, reason: "This is a tribute album." },
  { words: / (?:covers?|covered) /u, type: null, reason: "This is a cover version." },
  { words: / instrumentals? /u, type: null, reason: "This is an instrumental version." },
  { words: / singles? /u, type: "single", reason: "This is a single." },
  { words: / ep /u, type: "ep", reason: "This is an EP." },
  { words: / (?:live|unplugged|bootleg) /u, type: "live", reason: "This is a live recording." },
  { words: / demos? /u, type: "demo", reason: "This is a demo recording." },
  { words: / (?:remix|remixes|remixed) /u, type: "remix", reason: "This is a remix release." },
  {
    words: / (?:soundtrack|ost|original score|サウンドトラック) /u,
    type: "soundtrack",
    reason: "This is a soundtrack.",
  },
  {
    words: / (?:greatest hits|best of|anthology) /u,
    type: "compilation",
    reason: "This is a compilation.",
  },
];

const PACK =
  / (?:discography|discografia|discographie|diskografie|дискография|albums|collection|boxset|box set) /u;

function yearRange(tokens: readonly Token[], taken: readonly Span[]): boolean {
  return tokens.some((token, index) => {
    const before = tokens[index - 1];
    return (
      before !== undefined &&
      !covers(taken, index) &&
      !covers(taken, index - 1) &&
      isYear(before.text) &&
      isYear(token.text) &&
      /^\s*[-–]\s*$/u.test(token.gap)
    );
  });
}

// Words that describe a release without changing which album it is.
const NOISE = new Set(
  (
    "flac webflac alac ape wv wavpack mp3 aac m4a opus ogg vorbis wma lossless " +
    "kbps kbit khz bit bits vbr cbr v0 v2 hi res hires hd " +
    "cd cdda cdrip web webrip vinyl vinylrip lp sacd dvd eac log cue tracks image rip " +
    "deluxe edition ed remaster remastered remasters reissue expanded anniversary limited " +
    "special explicit clean perfect version standard bonus original japanese japan uk us eu jp de fr ru " +
    "mono stereo proper repack internal retail pmedia album the by + va " +
    "official uncompressed hdtracks"
  ).split(" "),
);

const NOISE_SHAPE =
  /^(?:\d+(?:bit|bits|b|khz|hz|kbps|kbit|k)|\d{1,2}(?:cd|lp)|\d{1,3}(?:st|[nr]d|th))$/u;

const FORMAT_WORD = /^(?:flac|alac|mp3|aac|lossless|opus|ogg|wav)$/u;

// Words that are harmless only beside certain others.
function isNoiseHere(tokens: readonly Token[], index: number): boolean {
  const text = tokens[index]?.text;
  if (text === "apple") {
    return tokens[index + 1]?.text === "lossless";
  }
  const before = tokens[index - 1]?.text ?? "";
  return text === "electronic" && (isYear(before) || FORMAT_WORD.test(before));
}

function isNoise(tokens: readonly Token[], index: number, afterName: boolean): boolean {
  const text = tokens[index]?.text ?? "";
  if (isNoiseHere(tokens, index)) {
    return true;
  }
  if (NOISE.has(text) || NOISE_SHAPE.test(text) || isYear(text)) {
    return true;
  }
  // 88 is an uploader's mark and the rest are rates.
  if (/^(?:88|128|192|256|320)$/u.test(text)) {
    return true;
  }
  if (!/^(?:1|2|16|24|44|48|96|176)$/u.test(text)) {
    return false;
  }
  // Straight after the name such a number is a sequel unless it reads as a
  // depth or a sample rate.
  const following = tokens[index + 1]?.text ?? "";
  return !afterName || /^\d|^(?:bit|khz)/u.test(following);
}

// A release group hangs off the end by a hyphen, after the technical words.
function isGroup(tokens: readonly Token[], index: number): boolean {
  return (
    index === tokens.length - 1 &&
    /(?:^|[^\s])-$/u.test(tokens[index]?.gap ?? "") &&
    tokens.slice(0, index).some((token) => NOISE.has(token.text) || isYear(token.text))
  );
}

function strayWords(tokens: readonly Token[], taken: readonly Span[]): boolean {
  return tokens.some(
    (token, index) =>
      !token.bracketed &&
      !covers(taken, index) &&
      !isNoise(tokens, index, covers(taken, index - 1) && /^\s*$/u.test(token.gap)) &&
      !isGroup(tokens, index),
  );
}

// "Black Album" and the like, the nickname of a self-titled record.
function nicknames(tokens: readonly Token[]): Span[] {
  return tokens.flatMap((token, index) =>
    /^(?:black|white|blue|red|green|grey)$/u.test(token.text) && tokens[index + 1]?.text === "album"
      ? [{ start: index, end: index + 2 }]
      : [],
  );
}

function albumSpellings(title: string): string[] {
  const whole = spellings(title);
  // A title made of signs alone, such as "+", has no words to spell.
  return whole.length > 0 ? whole : [fold(title).trim()];
}

interface Reading {
  readonly tokens: readonly Token[];
  readonly artists: readonly Span[];
  readonly albums: readonly Span[];
  readonly taken: readonly Span[];
  readonly years: readonly number[];
  readonly selfTitled: boolean;
  readonly sharedName: boolean;
}

function read(title: string, facts: AlbumFacts): Reading {
  const tokens = tokenize(title);
  const various = facts.variousArtists ? ["va", "various", "variousartists"] : [];
  const artistNames = [...facts.artistNames.flatMap((name) => spellings(name)), ...various];
  const albumNames = albumSpellings(facts.title);
  const selfTitled = albumNames.some((name) => artistNames.includes(name));
  const sharedName = facts.otherTitles.some((other) => joined(other) === joined(facts.title));
  const artists = findAll(tokens, artistNames).filter(
    (span) => tokens[span.start]?.bracketed === false,
  );
  const symbols = tokenize(facts.title).every((token) => /^[+÷×=]+$/u.test(token.text));
  const albums = findAll(tokens, albumNames).filter(
    (span) => !symbols || tokens[span.start]?.bracketed === false,
  );
  const nicknamed = selfTitled && !sharedName ? nicknames(tokens) : [];
  const taken = [...artists, ...albums, ...nicknamed];
  const years = tokens
    .filter((token, index) => isYear(token.text) && !covers(taken, index))
    .map((token) => Number(token.text));
  return { tokens, artists, albums, taken, years, selfTitled, sharedName };
}

function longerTitle(reading: Reading, facts: AlbumFacts): boolean {
  const wanted = joined(facts.title);
  return facts.otherTitles.some((other) => {
    const name = joined(other);
    return (
      name.length > wanted.length &&
      name.includes(wanted) &&
      occurrences(reading.tokens, name).some((span) =>
        // The artist's own name must not count as part of the other title.
        reading.albums.some((album) => !apart(span, album)),
      )
    );
  });
}

function wrongKind(reading: Reading, facts: AlbumFacts): string | null {
  const rest = reading.tokens
    .filter((_, index) => !covers(reading.taken, index))
    .map((token) => token.text)
    .join(" ");
  const types = new Set(
    [facts.primaryType ?? "", ...facts.secondaryTypes].map((type) => type.toLowerCase()),
  );
  const kind = KINDS.find(
    ({ words, type }) => (type === null || !types.has(type)) && words.test(` ${rest} `),
  );
  return kind?.reason ?? null;
}

// A box or four discs and more, wherever the title says so.
function isBox(tokens: readonly Token[], taken: readonly Span[]): boolean {
  return tokens.some((token, index) => {
    if (covers(taken, index)) {
      return false;
    }
    if (/^(?:box|boxset)$/u.test(token.text)) {
      return true;
    }
    const fused = /^(?<count>\d{1,2})cds?$/u.exec(token.text)?.groups?.count;
    if (fused !== undefined) {
      return Number(fused) >= 4;
    }
    // "46 CD", but not the rate in "24 96 CD".
    return (
      /^(?:cds?|discs)$/u.test(token.text) &&
      !covers(taken, index - 1) &&
      /^(?:[4-9]|[1-5]\d)$/u.test(tokens[index - 1]?.text ?? "") &&
      !/^(?:16|24|44|48|88)$/u.test(tokens[index - 2]?.text ?? "")
    );
  });
}

function isPack(reading: Reading): boolean {
  const rest = reading.tokens
    .filter((_, index) => !covers(reading.taken, index))
    .map((token) => token.text)
    .join(" ");
  return (
    PACK.test(` ${rest} `) ||
    yearRange(reading.tokens, reading.taken) ||
    isBox(reading.tokens, reading.taken)
  );
}

function selfTitledProblem(reading: Reading, yearKnown: boolean): string | null {
  if (reading.sharedName && !yearKnown) {
    return "Several albums have this name and the year does not tell which.";
  }
  if (reading.selfTitled && reading.albums.length < 2 && !yearKnown) {
    return "The album has the artist's name, so the title needs it twice or the year.";
  }
  return null;
}

function refusal(reading: Reading, facts: AlbumFacts, yearKnown: boolean): string | null {
  const { artists, albums, tokens, taken } = reading;
  if (artists.length === 0) {
    return "The artist is not in the title.";
  }
  if (isPack(reading)) {
    return "This looks like a discography.";
  }
  if (longerTitle(reading, facts)) {
    return "A longer title of the same artist fits better.";
  }
  if (
    !albums.some((album) => artists.some((artist) => apart(album, artist) || reading.selfTitled))
  ) {
    return "The album is not in the title.";
  }
  const kind = wrongKind(reading, facts);
  if (kind !== null) {
    return kind;
  }
  if (strayWords(tokens, taken)) {
    return "The title has words that do not belong to this album.";
  }
  return selfTitledProblem(reading, yearKnown);
}

export function matchMusicRelease(title: string, facts: AlbumFacts): MusicMatch {
  const reading = read(title, facts);
  const known = new Set(
    facts.year === null ? facts.editionYears : [facts.year, ...facts.editionYears],
  );
  const yearKnown = reading.years.some((year) => known.has(year));
  const yearFits = yearKnown || known.size === 0 || reading.years.length === 0;
  const reason = refusal(reading, facts, yearKnown);
  return { matches: reason === null, reason, yearFits };
}

// Case is kept; accents and the signs that upset indexer searches are not.
function plain(value: string): string {
  return decodeEntities(value)
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll("&", " and ")
    .replaceAll(/['’`]/gu, "")
    .replaceAll(/(?<=\p{L})!(?=\p{L})/gu, "i")
    .replaceAll(/\$(?=\p{L})|(?<=\p{L})\$/gu, "s")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function musicSearchQueries(
  facts: Pick<AlbumFacts, "title" | "artistNames" | "variousArtists" | "year">,
): string[] {
  const credited = facts.artistNames[0] ?? "";
  const artist = facts.variousArtists ? "VA" : plain(credited);
  const album = plain(facts.title);
  // A self-titled or wordless album is told apart by its year.
  const byYear = album === "" || joined(facts.title) === joined(credited);
  const second = byYear ? String(facts.year ?? album) : album;
  const original = `${artist} ${second}`.trim();
  const queries = [spellOut(original)];
  if (queries[0] !== original) {
    queries.push(original);
  }
  // "AC/DC" is uploaded as ACDC as often as AC DC.
  if (/\p{L}[/.-]\p{L}/u.test(credited) && !facts.variousArtists) {
    queries.push(spellOut(`${artist.replaceAll(" ", "")} ${second}`.trim()));
  }
  return queries.filter((query) => query !== "").slice(0, 2);
}
