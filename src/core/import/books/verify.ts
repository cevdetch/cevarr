import { languageMeets, languageName, toLanguageCode } from "../../languages";
import { matchBookRelease } from "../../releases/books";
import type { BookFacts } from "../../releases/books";
import { readAuthor } from "../../releases/books/authors";
import { isYear } from "../../releases/music-tokens";
import {
  ABRIDGED_WORDS,
  ADAPTATION_WORDS,
  AUDIO_WORDS,
  DERIVATIVE_WORDS,
  EBOOK_WORDS,
  positionsOf,
  readEdition,
  readNarrator,
  RELEASE_WORDS,
  volumeNumber,
} from "../../releases/books/signs";
import { readTitle, runsOf, span, titleWords, wordsOf } from "../../releases/books/words";
import type { BookMetadata } from "./reading";

/** Compares what a file says with the book it was downloaded for. */

/** How a release of each format is tagged and listed. */
const RELEASED = {
  ebook: { tag: "EPUB", category: 7020 },
  audiobook: { tag: "M4B", category: 3030 },
} as const;
const NOBODY = /^(?:unknown(?: author)?|anonymous|various(?: authors)?|calibre|admin|user)$/iu;
const NO_TITLE =
  /^(?:unknown|untitled|title|[\d\s_.-]+)$|^microsoft word\b|\.(?:docx?|pdf|epub|mobi|azw3?|indd|rtf|txt|html?)$/iu;

/** Words an album holds beside the names of the book. */
const FILLERS: ReadonlySet<string> = new Set(
  (
    "a an and audio audiobook audiobooks bolum book by cd chapter chronicles disc disk kisim " +
    "kitap novel of part pt roman saga series sesli the trilogy unabridged vol volume " +
    // Kinds of book, and a publisher that puts its name before titles.
    "hikaye hikayeler oyku oykuler yky"
  ).split(" "),
);
const NUMBERED = /^(?:book|cd|chapter|disc|disk|part|pt|vol)\d{1,3}$/u;
const BRACKETED = /\([^()]*\)|\[[^[\]]*\]/gu;

/** Writing systems a name can be told apart by. */
const SCRIPTS = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Arabic}/u,
  /\p{Script=Hebrew}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Georgian}/u,
  /\p{Script=Devanagari}/u,
  /\p{Script=Bengali}/u,
  /\p{Script=Tamil}/u,
  /\p{Script=Thai}/u,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
  /\p{Script=Hangul}/u,
];

/** Those written in a script the references use; others cannot be compared. */
function comparable(values: readonly string[], references: readonly string[]): readonly string[] {
  const known = SCRIPTS.filter((script) => references.some((reference) => script.test(reference)));
  return values.filter((value) => known.some((script) => script.test(value)));
}

function authorNames({ authors }: BookFacts): readonly string[] {
  return authors.flatMap(({ name, aliases }) => [name, ...aliases]);
}

function ownTitles(facts: BookFacts): readonly string[] {
  return [
    ...facts.titles,
    ...facts.otherLanguageTitles.map((other) => other.title),
    ...(facts.englishTitle === null ? [] : [facts.englishTitle]),
  ];
}

function holdsTitle(value: string, facts: BookFacts): boolean {
  const { words } = readTitle(value);
  return ownTitles(facts).some((wanted) => runsOf(words, titleWords(wanted)).length > 0);
}

function namesAuthor(value: string, facts: BookFacts): boolean {
  return readAuthor(readTitle(value).words, facts.authors).state !== "absent";
}

/** Judged as a release of the wanted format. */
function released(name: string, facts: BookFacts, size: number): ReturnType<typeof matchBookRelease> {
  const { tag, category } = RELEASED[facts.format];
  return matchBookRelease({ title: `${name} [${tag}]`, size, categories: [category] }, facts);
}

function judged(name: string, facts: BookFacts, size: number): ReturnType<typeof matchBookRelease> {
  const author = facts.authors[0]?.name ?? "";
  return released(`${author} - ${name}`, facts, size);
}

/** Whether a file or metadata name is this book's, by the rules for release titles. */
export function namesBook(name: string, facts: BookFacts, size: number): boolean {
  const { verdict, reason } = judged(name, facts, size);
  return verdict === "match" || reason === "The language is not stated";
}

/** Whether the name of the file or of the download is this book's. */
export function fitsByName(
  { file, release }: { readonly file: string; readonly release: string },
  facts: BookFacts,
  size: number,
): boolean {
  // A download's name need not state the format; the file has one.
  const { verdict, reason } = released(release, facts, size);
  return namesBook(file, facts, size) || verdict === "match" || reason === "The language is not stated";
}

function otherLanguage(language: string | null, facts: BookFacts): string | null {
  const code = language === null ? null : toLanguageCode(language);
  if (code === null || code === "und" || code === "mul") {
    return null;
  }
  if (languageMeets(code, facts.language) || languageMeets(facts.language, code)) {
    return null;
  }
  const wanted = languageName(facts.language) ?? facts.language;
  return `The file is in ${languageName(code) ?? code}, and the book is wanted in ${wanted}.`;
}

function otherAuthor(authors: readonly string[], facts: BookFacts): string | null {
  const named = comparable(authors, authorNames(facts)).filter((author) => !NOBODY.test(author.trim()));
  const isForeign = named.length > 0 && named.every((name) => !namesAuthor(name, facts));
  return isForeign ? `The file names another author: ${named.join(", ")}.` : null;
}

/** Whether a name stands for an author; a placeholder does not. */
export function statesAuthor(name: string | null | undefined): name is string {
  return name !== null && name !== undefined && name.trim() !== "" && !NOBODY.test(name.trim());
}

/** Whether a file's title says something; a placeholder does not. */
export function statesTitle(title: string | null): title is string {
  return title !== null && title.trim() !== "" && !NO_TITLE.test(title.trim());
}

type Words = ReturnType<typeof readTitle>["words"];

/** Claims each place the words of a name stand unclaimed, the longest name first; says where the last ends. */
function claim(words: Words, claimed: Set<number>, names: readonly (readonly string[])[]): number | null {
  let end: number | null = null;
  for (const name of names.toSorted((left, right) => right.length - left.length)) {
    for (const start of runsOf(words, name)) {
      const places = span(start, name.length);
      if (places.every((place) => !claimed.has(place))) {
        for (const place of places) {
          claimed.add(place);
        }
        end = Math.max(end ?? 0, start + name.length - 1);
      }
    }
  }
  return end;
}

/** Claims the narrator, format, edition and release words. */
function claimTags(words: Words, claimed: Set<number>): void {
  const open = span(0, words.length).filter((place) => !claimed.has(place));
  const tags = [
    ...[AUDIO_WORDS, EBOOK_WORDS, RELEASE_WORDS].flatMap((listed) => positionsOf(words, open, listed)),
    ...readNarrator(words).positions,
    ...readEdition(words).positions,
  ];
  for (const place of tags) {
    claimed.add(place);
  }
}

function isExplained(text: string): boolean {
  return FILLERS.has(text) || NUMBERED.test(text) || isYear(text) || volumeNumber(text) !== null;
}

/** Whether the words left are a subtitle: behind the title, after a colon or dash. */
function isSubtitle(words: Words, left: readonly number[], titleEnd: number): boolean {
  const first = left[0] ?? 0;
  const parted = span(titleEnd + 1, first - titleEnd).some((place) => /:|\s[-–—]\s/u.test(words[place]?.gap ?? ""));
  return first > titleEnd && parted;
}

/** A PDF that comes with the audio makes it no other version. */
const PDF_COMPANION = /\b(?:pdf companion|companion pdf)\b/giu;

/** Whether a name says it is this book shortened or retold, or is about it. */
function isOtherVersion(name: string, facts: BookFacts): boolean {
  const { words } = readTitle(name.replaceAll(PDF_COMPANION, " "));
  const claimed = new Set<number>();
  const series = facts.series === null ? [] : [facts.series.name];
  claim(
    words,
    claimed,
    [...ownTitles(facts), ...facts.subtitles, ...series].map((title) => titleWords(title)),
  );
  claim(
    words,
    claimed,
    authorNames(facts).map((author) => wordsOf(author)),
  );
  const left = span(0, words.length).filter((place) => !claimed.has(place));
  return [ABRIDGED_WORDS, DERIVATIVE_WORDS, ADAPTATION_WORDS].some(
    (listed) => positionsOf(words, left, listed).length > 0,
  );
}

/** Whether another title of the author takes in words nothing else explains. */
function holdsOtherTitle(words: Words, left: readonly number[], facts: BookFacts): boolean {
  return facts.otherTitles.some((title) => {
    const wanted = titleWords(title);
    return runsOf(words, wanted).some((start) => span(start, wanted.length).some((place) => left.includes(place)));
  });
}

/** The places of a name that are not this book's title. */
function outside(name: string, facts: BookFacts): readonly number[] {
  const { words } = readTitle(name);
  const claimed = new Set<number>();
  claim(
    words,
    claimed,
    ownTitles(facts).map((title) => titleWords(title)),
  );
  return span(0, words.length).filter((place) => !claimed.has(place));
}

/** Whether a tag holds this title and makes another book or version of it. */
function namesAnotherOf(title: string, facts: BookFacts): boolean {
  return (
    holdsTitle(title, facts) &&
    (isOtherVersion(title, facts) || holdsOtherTitle(readTitle(title).words, outside(title, facts), facts))
  );
}

/**
 * Whether a name says something beside this book: a word is left once its
 * title, its author and what usually stands with them are taken out, and it is
 * no subtitle. `isStated` is that the title is known from elsewhere.
 */
function namesSomethingElse(name: string, facts: BookFacts, isStated = false): boolean {
  if (NO_TITLE.test(name.trim()) || NOBODY.test(name.trim())) {
    return false;
  }
  // Read before the brackets go.
  if (isOtherVersion(name, facts)) {
    return true;
  }
  const { words } = readTitle(name.replaceAll(BRACKETED, " "));
  const claimed = new Set<number>();
  const titleEnd = claim(
    words,
    claimed,
    ownTitles(facts).map((title) => titleWords(title)),
  );
  claim(
    words,
    claimed,
    authorNames(facts).map((author) => wordsOf(author)),
  );
  // Without the title, the series name stands for another book of it.
  if (titleEnd !== null || isStated) {
    const around = [...facts.subtitles, ...(facts.series === null ? [] : [facts.series.name])];
    claim(
      words,
      claimed,
      around.map((part) => titleWords(part)),
    );
  }
  claimTags(words, claimed);
  const left = span(0, words.length).filter((place) => !claimed.has(place) && !isExplained(words[place]?.text ?? ""));
  return (
    left.length > 0 && (holdsOtherTitle(words, left, facts) || titleEnd === null || !isSubtitle(words, left, titleEnd))
  );
}

function otherTitle(title: string | null, facts: BookFacts, size: number): string | null {
  if (!statesTitle(title)) {
    return null;
  }
  const isOwn =
    comparable([title], ownTitles(facts)).length === 0 ||
    (holdsTitle(title, facts) && judged(title, facts, size).verdict !== "no" && !namesSomethingElse(title, facts));
  return isOwn ? null : `The file looks like another book: "${title}".`;
}

export interface TagNames {
  readonly people: readonly string[];
  /** Album tags without their part marks. */
  readonly albums: readonly string[];
  readonly titles: readonly string[];
}

/**
 * Why audio tags name another book: their album, or else their one title, names
 * something else, or neither the author nor the title is this book's.
 */
export function tagContradiction({ people, albums, titles }: TagNames, facts: BookFacts): string | null {
  const who = comparable(people, authorNames(facts));
  const what = comparable(titles, ownTitles(facts));
  // Several titles without an album are the names of chapters.
  const named = albums.length > 0 || titles.length > 1 ? albums : titles;
  // A tag that states the title lets the album name the series alone.
  const isStated = titles.some((title) => holdsTitle(title, facts) && !namesSomethingElse(title, facts));
  const other =
    comparable(named, ownTitles(facts)).find((album) => namesSomethingElse(album, facts, isStated)) ??
    what.find((title) => namesAnotherOf(title, facts));
  if (other !== undefined) {
    const by = who.length === 0 ? "" : ` by ${who.join(", ")}`;
    return `The tags name another book: "${other}"${by}.`;
  }
  if (
    who.length === 0 ||
    what.length === 0 ||
    who.some((name) => namesAuthor(name, facts)) ||
    what.some((title) => holdsTitle(title, facts))
  ) {
    return null;
  }
  return `The tags name another book: "${what[0] ?? ""}" by ${who.join(", ")}.`;
}

/** Why the file is clearly not this book, or null. Missing metadata says nothing. */
export function contradiction(metadata: BookMetadata, facts: BookFacts, size: number): string | null {
  return (
    otherLanguage(metadata.language, facts) ??
    otherAuthor(metadata.authors, facts) ??
    otherTitle(metadata.title, facts, size)
  );
}
