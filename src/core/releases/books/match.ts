import { isYear } from "../music-tokens";
import { readAuthor } from "./authors";
import { codeTags, namingHints, readLanguages } from "./languages";
import type { Languages } from "./languages";
import { readBookRelease } from "./parse";
import type { BookReading } from "./parse";
import {
  ADAPTATION_WORDS,
  AUDIO_WORDS,
  DERIVATIVE_WORDS,
  EBOOK_WORDS,
  positionsOf,
  readNarrator,
  readPack,
  readVolumes,
  refusal,
  RELEASE_WORDS,
  volumeNumber,
} from "./signs";
import type { BookFacts, BookMatch, BookReleaseInput } from "./types";
import { runsOf, span, titleWords } from "./words";
import type { Word } from "./words";

export const REASON_NO_FORMAT = "The format is not stated";

const SEVERAL = "Several books in one";
const ANOTHER_BOOK = "Another book by this author";
const ARTICLE = /^(?:the|a|an)$/u;

interface Run {
  readonly start: number;
  readonly length: number;
  readonly title: string;
}

/** Which words of a release name are accounted for. */
interface Ledger {
  readonly claim: (positions: Iterable<number>) => void;
  /** The positions not yet accounted for. */
  readonly open: () => number[];
  readonly isOpen: (position: number) => boolean;
}

function ledger(words: readonly Word[]): Ledger {
  const claimed = new Set<number>();
  return {
    claim(positions: Iterable<number>): void {
      for (const position of positions) {
        claimed.add(position);
      }
    },
    open: (): number[] => span(0, words.length).filter((position) => !claimed.has(position)),
    isOpen: (position: number): boolean => !claimed.has(position),
  };
}

function findRuns(words: readonly Word[], titles: readonly string[]): Run[] {
  return titles.flatMap((title) => {
    const wanted = titleWords(title);
    return runsOf(words, wanted).map((start) => ({
      start,
      length: wanted.length,
      title: wanted.join(" "),
    }));
  });
}

function covers(outer: Run, inner: Run): boolean {
  return (
    outer.length > inner.length &&
    outer.start <= inner.start &&
    outer.start + outer.length >= inner.start + inner.length
  );
}

// An article in front of a title, or behind it after a comma.
function articles(words: readonly Word[], { start, length }: Run): number[] {
  const after = words[start + length];
  return [
    ...(ARTICLE.test(words[start - 1]?.text ?? "") ? [start - 1] : []),
    ...(after !== undefined && ARTICLE.test(after.text) && after.gap.includes(",")
      ? [start + length]
      : []),
  ];
}

interface Titles {
  readonly wanted: readonly Run[];
  /** Another title of the author, and whether it holds the wanted one. */
  readonly other: "none" | "beside" | "around";
  readonly foreign: boolean;
}

// The "or" of "The Hobbit, or There and Back Again".
function joiners(
  words: readonly Word[],
  titles: readonly Run[],
  subtitles: readonly Run[],
): number[] {
  return titles.flatMap((title) => {
    const at = title.start + title.length;
    const next = ARTICLE.test(words[at + 1]?.text ?? "") ? at + 2 : at + 1;
    return words[at]?.text === "or" && subtitles.some((run) => run.start === next) ? [at] : [];
  });
}

function readTitles(
  { text, words }: BookReading["reading"],
  facts: BookFacts,
  book: Ledger,
): Titles {
  // A language code in brackets is a tag before it is a word of a title.
  const tags = codeTags(text, words);
  const free = (run: Run): boolean =>
    span(run.start, run.length).every((at) => book.isOpen(at) && !tags.has(at));
  const wanted = findRuns(words, facts.titles).filter((run) => free(run));
  const subtitles = findRuns(words, facts.subtitles).filter((run) => free(run));
  const own = new Set([...facts.titles, ...facts.subtitles].map((t) => titleWords(t).join(" ")));
  const taken = new Set([...wanted, ...subtitles].flatMap((run) => span(run.start, run.length)));
  // A title that is the book's own is not another one, whatever list it is in.
  const elsewhere = (titles: readonly string[]): Run[] =>
    findRuns(words, titles).filter(
      (run) =>
        !own.has(run.title) &&
        free(run) &&
        (wanted.some((inner) => covers(run, inner)) ||
          span(run.start, run.length).every((at) => !taken.has(at))),
    );
  const others = elsewhere(facts.otherTitles);
  const foreign =
    elsewhere(
      facts.otherLanguageTitles
        .filter(({ language }) => language !== facts.language)
        .map(({ title }) => title),
    ).length > 0;
  let other: Titles["other"] = others.length > 0 ? "beside" : "none";
  if (others.some((run) => wanted.some((inner) => covers(run, inner)))) {
    other = "around";
  }
  book.claim(joiners(words, wanted, subtitles));
  for (const run of [...wanted, ...subtitles]) {
    book.claim([...span(run.start, run.length), ...articles(words, run)]);
  }
  return { wanted, other, foreign };
}

// The series name and its number: null unless a number contradicts the book's.
function readSeries(
  words: readonly Word[],
  series: BookFacts["series"],
  book: Ledger,
): { readonly named: boolean; readonly wrong: boolean } {
  const numbers: number[] = [];
  let named = false;
  const name = series === null ? [] : titleWords(series.name);
  for (const start of runsOf(words, name)) {
    if (!span(start, name.length).every((at) => book.isOpen(at))) {
      continue;
    }
    named = true;
    book.claim(span(start, name.length));
    const after = start + name.length;
    const next = volumeNumber(words[after]?.text ?? "");
    if (next !== null && book.isOpen(after)) {
      numbers.push(next);
      book.claim([after]);
    }
    // "Book One of The Wheel of Time".
    const article = ARTICLE.test(words[start - 1]?.text ?? "") ? start - 1 : start;
    if (article !== start) {
      book.claim([article]);
    }
    if (words[article - 1]?.text === "of") {
      book.claim([article - 1]);
    }
  }
  for (const volume of readVolumes(words, book.open())) {
    numbers.push(volume.number);
    book.claim(volume.positions);
  }
  const position = series?.position ?? null;
  return { named, wrong: position !== null && numbers.some((number) => number !== position) };
}

// "Title by Someone" or "Title - Some Name", where neither is the wanted author.
function namesSomeoneElse(words: readonly Word[], book: Ledger): boolean {
  const credited = words.some(
    (word, at) =>
      word.text === "by" &&
      book.isOpen(at) &&
      !/^(?:read|narrated|written|performed)$/u.test(words[at - 1]?.text ?? "") &&
      book.isOpen(at + 1) &&
      /^\p{L}+$/u.test(words[at + 1]?.text ?? ""),
  );
  if (credited) {
    return true;
  }
  const segments: number[][] = [[]];
  let position = -1;
  for (const word of words) {
    position += 1;
    const parted =
      /\s[-–—]\s|\||\s\/\s/u.test(word.gap) || word.block !== words[position - 1]?.block;
    if (parted) {
      segments.push([]);
    }
    segments.at(-1)?.push(position);
  }
  return segments.some(
    (segment) =>
      (segment.length === 2 || segment.length === 3) &&
      segment.every((at) => {
        const word = words[at];
        return (
          word !== undefined &&
          book.isOpen(at) &&
          !word.bracketed &&
          /^\p{L}+$/u.test(word.text) &&
          !/^(?:the|a|of|and|edition|classics?|series|special|new|version)$/u.test(word.text)
        );
      }),
  );
}

// Words that no part of the book or of the release explains.
function leftOver(words: readonly Word[], wanted: readonly Run[], book: Ledger): number[] {
  const blocks = new Set(
    wanted
      .map((run) => words[run.start])
      .flatMap((word) => (word?.bracketed === true ? [word.block] : [])),
  );
  return book.open().filter((at) => {
    const word = words[at];
    if (word === undefined || word.text === "+" || isYear(word.text)) {
      return false;
    }
    // A tag in brackets says nothing about which book it is, unless the title is in it.
    return !word.bracketed || blocks.has(word.block);
  });
}

const FILE_FORMAT = /^(?:epub|mobi|azw3?|pdf|m4b|m4a|mp3|aac|flac|opus|ogg)$/u;
const OTHER_WORK =
  /^(?:book|part|volume|sequel|prequel|series|saga|cycle|stories|story|novella|guide|manual|review|excerpt|extract|preview|sampler|teaser|extras?|bonus|appendix|bundle|pack|set|duology|quartet|comic|graphic|abridged|lecture|interview|podcast|music)$/u;

/** Whether the one word left over is the uploader's name: the last word, right behind the format. */
function isUploader(words: readonly Word[], left: readonly number[]): boolean {
  const [at] = left;
  if (at === undefined || left.length > 1 || at !== words.length - 1) {
    return false;
  }
  const word = words[at]?.text ?? "";
  const before = words[at - 1]?.text ?? "";
  const format = /^\d{2,3}(?:k|kbps)?$/u.test(before) ? (words[at - 2]?.text ?? "") : before;
  return (
    FILE_FORMAT.test(format) &&
    /^\p{L}[\p{L}\p{N}]{2,}$/u.test(word) &&
    volumeNumber(word) === null &&
    !OTHER_WORK.test(word)
  );
}

function isTag(word: Word | undefined): boolean {
  return word !== undefined && (EBOOK_WORDS.has(word.text) || AUDIO_WORDS.has(word.text));
}

// Claims the format and release words, and the joining words between them.
function claimTags(words: readonly Word[], book: Ledger, group: string | null): void {
  for (const listed of [EBOOK_WORDS, AUDIO_WORDS, RELEASE_WORDS]) {
    book.claim(positionsOf(words, book.open(), listed));
  }
  book.claim(readNarrator(words).positions);
  for (const at of book.open()) {
    const [before, word, after] = [words[at - 1], words[at]?.text ?? "", words[at + 1]];
    const bitrate = /^(?:32|48|56|62|63|64|80|96|128|160|192|256|320)$/u.test(word);
    if (
      (word === "and" && (isTag(before) || isTag(after))) ||
      (bitrate && isTag(before)) ||
      word === "by" ||
      (word === "written" && after?.text === "by") ||
      word === group?.toLowerCase()
    ) {
      book.claim([at]);
    }
  }
}

function languageProblem(
  languages: Languages,
  wanted: readonly Run[],
  facts: BookFacts,
): { readonly verdict: "no" | "unsure"; readonly reason: string } | null {
  if (languages.multi || languages.named.includes(facts.language)) {
    return null;
  }
  if (languages.named.length > 0) {
    return { verdict: "no", reason: "In another language" };
  }
  if (languages.hinted.includes(facts.language)) {
    return null;
  }
  if (languages.hinted.length > 0) {
    return { verdict: "unsure", reason: "May be in another language" };
  }
  if (facts.language === "en") {
    return null;
  }
  const shared = new Set(
    [
      ...(facts.englishTitle === null ? [] : [facts.englishTitle]),
      ...facts.otherLanguageTitles
        .filter(({ language }) => language !== facts.language)
        .map(({ title }) => title),
    ].map((title) => titleWords(title).join(" ")),
  );
  // A number reads the same in every language.
  const tells = wanted.some(({ title }) => !shared.has(title) && !/^[\d ]+$/u.test(title));
  return tells ? null : { verdict: "unsure", reason: "The language is not stated" };
}

function no(reason: string): Omit<BookMatch, "parsed"> {
  return { verdict: "no", reason };
}

function unsure(reason: string): Omit<BookMatch, "parsed"> {
  return { verdict: "unsure", reason };
}

function judge(
  release: BookReleaseInput,
  facts: BookFacts,
  { reading, kind, parsed }: BookReading,
): Omit<BookMatch, "parsed"> {
  const { words, text, truncated } = reading;
  const book = ledger(words);
  const author = readAuthor(words, facts.authors);
  book.claim(author.positions);
  const titles = readTitles(reading, facts, book);
  const read = readLanguages(text, words, book.open());
  const languages = {
    ...read,
    hinted: [...read.hinted, ...namingHints(parsed.title, text)],
  };
  // Before the tags are claimed: "CBR" and "abridged" are tags that can refuse.
  const refused = refusal(reading, release.categories, book.open());
  claimTags(words, book, parsed.releaseGroup);
  const series = readSeries(words, facts.series, book);

  if (refused !== null) {
    return no(refused);
  }
  if (kind.kind !== facts.format && kind.kind !== "both" && kind.kind !== "unknown") {
    return no(
      facts.format === "ebook" ? "An audiobook, not an ebook" : "An ebook, not an audiobook",
    );
  }
  if (positionsOf(words, book.open(), DERIVATIVE_WORDS).length > 0) {
    return no("A book about it, not the book itself");
  }
  if (titles.other === "around") {
    return no(ANOTHER_BOOK);
  }
  const found = titles.wanted.length > 0;
  if (author.state === "absent" && found && namesSomeoneElse(words, book)) {
    return no("Another author");
  }
  book.claim(languages.positions);
  const language = languageProblem(languages, titles.wanted, facts);
  if (language?.verdict === "no") {
    return no(language.reason);
  }
  if (titles.foreign) {
    return no("In another language");
  }
  const pack = readPack(words, book.open());
  const related = found || series.named || author.state !== "absent";
  if (pack !== null) {
    const position = facts.series?.position ?? null;
    const { range } = pack;
    if (range !== null && position !== null && (position < range.first || position > range.last)) {
      return no("Other books of the series");
    }
    return related ? unsure(SEVERAL) : no("Another title");
  }
  if (series.wrong) {
    return no("Another number in the series");
  }
  if (!found) {
    if (titles.other !== "none") {
      return no(ANOTHER_BOOK);
    }
    if (truncated) {
      return unsure("The name is cut off before the title ends");
    }
    return series.named ? unsure("The title is not in the name") : no("Another title");
  }
  if (titles.other === "beside") {
    return unsure(SEVERAL);
  }
  if (positionsOf(words, span(0, words.length), ADAPTATION_WORDS).length > 0) {
    return unsure("An adaptation, not the book as written");
  }
  if (author.state !== "full") {
    return unsure(
      author.state === "partial"
        ? "The author is not named in full"
        : "The author is not in the name",
    );
  }
  if (kind.kind === "both") {
    return unsure("Names both an ebook and an audiobook");
  }
  if (kind.kind === "unknown" || (facts.format === "ebook" && !kind.stated)) {
    return unsure(REASON_NO_FORMAT);
  }
  if (parsed.quality === null) {
    return unsure("A format that is not taken");
  }
  const left = leftOver(words, titles.wanted, book);
  if (left.length > 0 && !isUploader(words, left)) {
    return unsure("The name has words that are not this book's");
  }
  return language === null ? { verdict: "match", reason: null } : unsure(language.reason);
}

/** Whether a release is the wanted book, in the wanted format and language. */
export function matchBookRelease(release: BookReleaseInput, facts: BookFacts): BookMatch {
  const read = readBookRelease(release.title, release.size, release.categories);
  return { ...judge(release, facts, read), parsed: read.parsed };
}
