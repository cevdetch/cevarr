// What the words of a release name say about what it holds. Each reader takes the
// positions to look at, so that a matcher can leave out the words of the title.
import type { Word } from "./words";

export interface Found {
  readonly positions: readonly number[];
}

function textAt(words: readonly Word[], position: number): string {
  return words[position]?.text ?? "";
}

/** Positions where a word, or a pair written "first second", is one of the listed. */
export function positionsOf(
  words: readonly Word[],
  positions: readonly number[],
  listed: ReadonlySet<string>,
): number[] {
  const open = new Set(positions);
  const found = new Set<number>();
  for (const position of positions) {
    if (listed.has(textAt(words, position))) {
      found.add(position);
    }
    const pair = `${textAt(words, position)} ${textAt(words, position + 1)}`;
    if (open.has(position + 1) && listed.has(pair)) {
      found.add(position).add(position + 1);
    }
  }
  return [...found];
}

function set(...listed: string[]): ReadonlySet<string> {
  return new Set(listed);
}

export const EBOOK_WORDS = set(
  "epub",
  "mobi",
  "azw3",
  "azw",
  "pdf",
  "ebook",
  "ebooks",
  "e book",
  "e books",
  "e kitap",
  "kindle",
  "fb2",
  "rtf",
  "txt",
  "djvu",
);

export const AUDIO_WORDS = set(
  "m4b",
  "m4a",
  "mp3",
  "aac",
  "flac",
  "opus",
  "ogg",
  "audiobook",
  "audiobooks",
  "audio book",
  "unabridged",
  "read by",
  "narrated by",
  "sesli kitap",
  "graphic audio",
  "graphicaudio",
  "livre audio",
  "audio play",
  "hoerbuch",
  "horbuch",
  "hoerspiel",
  "horspiel",
  "ljudbok",
);

export const RELEASE_WORDS = set("retail", "repack", "proper", "vbr", "cbr");

export const DERIVATIVE_WORDS = set(
  "summary",
  "summaries",
  "study guide",
  "workbook",
  "companion",
  "analysis",
  "notes",
  "biography",
  "sheet music",
  "coloring",
  "colouring",
  "boxed",
  "ozet",
  "zusammenfassung",
);

export const ADAPTATION_WORDS = set(
  "adaptation",
  "adapted",
  "dramatized",
  "dramatised",
  "dramatization",
  "dramatisation",
  "full cast",
  "radio play",
  "radio drama",
  "audio play",
  "piece radio",
  "hoerspiel",
  "horspiel",
  "graphic audio",
  "graphicaudio",
  "uyarlama",
);

export const ABRIDGED_WORDS = set(
  "abridged",
  "kisaltilmis",
  "gekurzt",
  "gekuerzt",
  "gekurzte",
  "gekuerzte",
);

const COMIC_WORDS = set(
  "cbz",
  "c2c",
  "comic",
  "comics",
  "manga",
  "graphic novel",
  "graphic history",
  "quadrinhos",
);

const VIDEO_WORDS = set(
  "1080p",
  "720p",
  "2160p",
  "bluray",
  "x264",
  "x265",
  "h264",
  "hdtv",
  "webrip",
  "dvdrip",
);

const MUSIC_WORDS = set("ost", "soundtrack", "discography");

const NUMBER = /^\d{1,3}$/u;

const NUMBER_WORDS = "one two three four five six seven eight nine ten eleven twelve".split(" ");
const ROMAN = "i ii iii iv v vi vii viii ix x".split(" ");
const VOLUME = /^(?:book|vol|volume|band|tome|cilt)$/u;

export function volumeNumber(word: string): number | null {
  if (NUMBER.test(word)) {
    return Number(word);
  }
  const index = Math.max(NUMBER_WORDS.indexOf(word), ROMAN.indexOf(word));
  return index === -1 ? null : index + 1;
}

/** "Part Two", "CD2", "2. Kısım" or "1 of 3". */
function isPart(words: readonly Word[], positions: readonly number[]): boolean {
  const open = new Set(positions);
  const numberAt = (position: number): boolean =>
    open.has(position) && volumeNumber(textAt(words, position)) !== null;
  return positions.some((position) => {
    const word = textAt(words, position);
    if (/^(?:cd|disc|disk|part|pt)\d{1,2}$/u.test(word)) {
      return true;
    }
    if (/^(?:cd|disc|disk|part|pt|teil|kisim|bolum)$/u.test(word)) {
      // Turkish puts the number first.
      return numberAt(position + 1) || (/^(?:kisim|bolum)$/u.test(word) && numberAt(position - 1));
    }
    // "Book 2 of 5" counts the series, not the parts of one book.
    return (
      word === "of" &&
      numberAt(position - 1) &&
      numberAt(position + 1) &&
      !VOLUME.test(textAt(words, position - 2))
    );
  });
}

/** Why a release can never be a book to take, or null. */
export function refusal(
  { text, words }: { readonly text: string; readonly words: readonly Word[] },
  categories: readonly number[],
  positions: readonly number[],
): string | null {
  const has = (listed: ReadonlySet<string>): boolean =>
    positionsOf(words, positions, listed).length > 0;
  if (has(set("exe", "lnk", "scr"))) {
    return "Holds a program";
  }
  if (has(set("password", "passworded", "sifreli"))) {
    return "Protected by a password";
  }
  if (
    (has(set("aax", "aaxc", "acsm", "drm")) && !has(set("drm free", "no drm"))) ||
    /(?:\.|[([] ?)AA ?(?:[)\]]|$)/u.test(text)
  ) {
    return "Protected by DRM";
  }
  // "CBR" is also a constant bitrate.
  if (categories.includes(7030) || has(COMIC_WORDS) || (has(set("cbr")) && !has(AUDIO_WORDS))) {
    return "A comic";
  }
  const issue = positions.some(
    (position) => textAt(words, position) === "issue" && NUMBER.test(textAt(words, position + 1)),
  );
  if (categories.includes(7010) || has(set("magazine")) || issue) {
    return "A magazine";
  }
  const onlyVideo =
    categories.length > 0 && categories.every((id) => /^[25]\d{3}$/u.test(String(id)));
  if (onlyVideo || has(VIDEO_WORDS)) {
    return "A video";
  }
  if (has(MUSIC_WORDS)) {
    return "Music";
  }
  if (has(set("sample"))) {
    return "Only a sample";
  }
  if (has(ABRIDGED_WORDS)) {
    return "Abridged";
  }
  return isPart(words, positions) ? "Only one part of the book" : null;
}

export interface Pack extends Found {
  /** The volumes named as a range, when the name gives one. */
  readonly range: { readonly first: number; readonly last: number } | null;
}

/** Signs that the release holds more than one book. */
export function readPack(words: readonly Word[], positions: readonly number[]): Pack | null {
  const found = positionsOf(
    words,
    positions,
    set("books", "collection", "complete", "trilogy", "omnibus", "anthology", "box set", "2 in 1"),
  );
  found.push(...positionsOf(words, positions, set("and other", "and others")));
  const open = new Set(positions);
  let range: Pack["range"] = null;
  for (const position of positions) {
    const [first, second] = [textAt(words, position), textAt(words, position + 1)];
    if (!open.has(position + 1) || !NUMBER.test(first) || !NUMBER.test(second)) {
      continue;
    }
    const lead = textAt(words, position - 1);
    const dashed = /^ *[-–~] *$/u.test(words[position + 1]?.gap ?? "");
    if (Number(first) < Number(second) && (dashed || /^(?:books|vols?|volumes)$/u.test(lead))) {
      range = { first: Number(first), last: Number(second) };
      found.push(position, position + 1);
    }
  }
  return found.length > 0 ? { positions: found, range } : null;
}

export interface Volume extends Found {
  readonly number: number;
}

/** The numbers written as a volume: "Book 2", "#2" or "2. Kitap". */
export function readVolumes(words: readonly Word[], positions: readonly number[]): Volume[] {
  const open = new Set(positions);
  return positions.flatMap((position) => {
    const word = textAt(words, position);
    const next = volumeNumber(textAt(words, position + 1));
    if (VOLUME.test(word) && open.has(position + 1) && next !== null) {
      return [{ positions: [position, position + 1], number: next }];
    }
    if (!NUMBER.test(word)) {
      return [];
    }
    if (words[position]?.gap.includes("#") === true) {
      return [{ positions: [position], number: Number(word) }];
    }
    return textAt(words, position + 1) === "kitap" && open.has(position + 1)
      ? [{ positions: [position, position + 1], number: Number(word) }]
      : [];
  });
}

const EDITION = /^(?:edition|ausgabe|sonderausgabe|baski|basim)$/u;
const EDITION_KIND =
  /^(?:\d{1,3}[a-z]{2}|anniversary|special|new|revised|updated|expanded|deluxe|illustrated|collectors|classic)$/u;

/** "40th Anniversary Edition": the word for an edition and the words that say which. */
export function readEdition(words: readonly Word[]): Found {
  const positions: number[] = [];
  let at = -1;
  for (const word of words) {
    at += 1;
    if (EDITION.test(word.text)) {
      positions.push(at);
      for (let before = at - 1; EDITION_KIND.test(textAt(words, before)); before -= 1) {
        positions.push(before);
      }
    }
  }
  return { positions };
}

/** The narrator named after "read by" or "narrated by". */
export function readNarrator(words: readonly Word[]): Found {
  const lead = words.findIndex(
    (word, position) =>
      /^(?:read|narrated|narration)$/u.test(word.text) && textAt(words, position + 1) === "by",
  );
  const positions: number[] = [];
  if (lead === -1) {
    return { positions };
  }
  let position = lead + 1;
  for (const word of words.slice(lead + 2, lead + 6)) {
    position += 1;
    const stops =
      (position > lead + 2 &&
        (/[-–|,/]/u.test(word.gap) || word.block !== words[lead + 2]?.block)) ||
      /^(?:\d+|and|the|german|english|french|turkish)$/u.test(word.text) ||
      [AUDIO_WORDS, EBOOK_WORDS, RELEASE_WORDS, DERIVATIVE_WORDS].some((listed) =>
        listed.has(word.text),
      );
    if (stops) {
      break;
    }
    positions.push(position);
  }
  return { positions };
}
