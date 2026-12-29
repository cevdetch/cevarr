import { languageName } from "../languages";

/** What a release title says can be heard. */
export interface ReleaseAudio {
  /** Languages named, by code without a region. */
  readonly languages: readonly string[];
  /** More languages than those named, one of them the original. */
  readonly multi: boolean;
  /** Dubbed, without saying into what. */
  readonly dubbed: boolean;
}

/** A title that says nothing: the release is in the original language. */
export const UNMARKED: ReleaseAudio = { languages: [], multi: false, dubbed: false };

const WORDS: Readonly<Record<string, string>> = {
  ar: "arabic ara",
  bg: "bulgarian bul",
  cs: "czech cze",
  da: "danish",
  de: "german deutsch ger deu",
  el: "greek gre",
  en: "english eng",
  es: "spanish espanol castellano latino esp spa",
  fa: "persian farsi",
  fi: "finnish",
  fr: "french truefrench vf vff vfi vfq vf2 vof fra",
  he: "hebrew heb",
  hi: "hindi hin",
  hu: "hungarian hun",
  id: "indonesian",
  it: "italian ita",
  ja: "japanese jpn jap",
  ko: "korean kor",
  ku: "kurdish kurdi",
  nl: "dutch flemish",
  no: "norwegian",
  pl: "polish",
  pt: "portuguese dublado brazilian por",
  ro: "romanian",
  ru: "russian rus",
  sv: "swedish swe",
  ta: "tamil",
  te: "telugu",
  th: "thai",
  tr: "turkish turkce tur trdub trdublaj",
  uk: "ukrainian ukr",
  vi: "vietnamese",
  zh: "chinese mandarin cantonese chi",
};

const LANGUAGE_OF = new Map(
  Object.entries(WORDS).flatMap(([code, words]) => words.split(" ").map((word) => [word, code])),
);

/** Read only in capitals, as most of these are words of some title. */
const SHORT_FORMS: Readonly<Record<string, string>> = {
  DE: "de",
  EN: "en",
  ES: "es",
  FR: "fr",
  IT: "it",
  JA: "ja",
  JP: "ja",
  KO: "ko",
  KR: "ko",
  NL: "nl",
  PL: "pl",
  PT: "pt",
  RU: "ru",
  TR: "tr",
  UA: "uk",
  ZH: "zh",
};

const MULTI = /^(?:multi\d?|dual|(?:dual|multi)audio)$/iu;
/** Says the same wherever it stands, also in a name without a season or a year. */
const DUAL_AUDIO = /(?<![\p{L}\d])(?:dual|multi)[ ._-]?audio(?![\p{L}\d])/iu;
const DUBBED = /^(?:dub|dubbed|dublaj|dublajli)$/iu;
const SUBTITLES = /^(?:e?subs?|subbed|subtitles?|softsubs?|hardsubs?|altyazi|altyazili)$/iu;
/** Words that describe a release, next to which a language is a language and not part of a title. */
const TECHNICAL =
  /^(?:\d{3,4}[ip]|4k|uhd|web|webrip|webdl|dl|rip|bluray|blu|ray|brrip|bdrip|bdremux|bd|br|remux|hdtv|hdtvrip|hdrip|dvd|dvdrip|dvd[59r]|vhsrip|av1|hevc|avc|[hx]?26[45]|[hx]|xvid|divx|hdr|hdr10|sdr|dv|dovi|vision|\d{1,2}bit|aac\d?|ac3d?|e?ac3|ddp?\d?|dts|hd|truehd|atmos|flac|opus|mp3|audio|proper|repack|rerip|internal|limited|extended|unrated|uncut|remastered|theatrical|imax|complete|amzn|nf|dsnp|hmax|max|atvp|hulu|pcok|cr|vo|ov|vost|vostfr|subfrench)$/iu;

const EPISODES = /(?<![\p{L}\d])(?:S\d{1,3}(?:[ ._-]?E\d{1,3})*|\d{1,2}x\d{2,3}|Season[ ._]?\d{1,3})(?![\p{L}\d])/iu;
const YEAR = /(?<![\p{L}\d])(?:19|20)\d{2}(?![\p{L}\d])/gu;
const RESOLUTION = /(?<![\p{L}\d])(?:\d{3,4}[ip]|4k|uhd)(?![\p{L}\d])/iu;

/**
 * The part of a release name behind its episode number or its year, where a
 * language is not part of the title; null when it has neither.
 */
function behindTitle(name: string): string | null {
  const episodes = EPISODES.exec(name);
  if (episodes !== null) {
    return name.slice(episodes.index + episodes[0].length);
  }
  // A title may hold a year of its own, so the last one in front of the quality counts.
  const resolution = RESOLUTION.exec(name)?.index ?? name.length;
  const years = [...name.matchAll(YEAR)];
  const year = years.findLast((match) => match.index < resolution) ?? years[0];
  return year === undefined ? null : name.slice(year.index + year[0].length);
}

/** "Türkçe" as "Turkce"; the dotless i of Turkish is a letter of its own, not an accent. */
function withoutAccents(text: string): string {
  return text
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll("ı", "i");
}

/** The code of the language a word names; short codes count only as written in capitals. */
export function languageOf(word: string | undefined): string | null {
  return word === undefined ? null : (LANGUAGE_OF.get(word.toLowerCase()) ?? SHORT_FORMS[word] ?? null);
}

/** Positions of the languages that a word such as "SUBS" makes a subtitle. */
function subtitleLanguages(words: readonly string[]): ReadonlySet<number> {
  const found = new Set<number>();
  for (const [index, word] of words.entries()) {
    if (!SUBTITLES.test(word)) {
      continue;
    }
    // "SUB.ITA.ENG" names them behind the word, "ENG.SUBS" the one in front of it.
    let next = index + 1;
    while (languageOf(words[next]) !== null) {
      found.add(next);
      next += 1;
    }
    if (next === index + 1) {
      found.add(index - 1);
    }
  }
  return found;
}

function isMark(word: string | undefined): boolean {
  return (
    word !== undefined &&
    (languageOf(word) !== null || [MULTI, DUBBED, SUBTITLES, TECHNICAL].some((pattern) => pattern.test(word)))
  );
}

/** Whether a word of a release name is about its languages or its subtitles. */
export function isLanguageWord(word: string): boolean {
  const plain = withoutAccents(word);
  return languageOf(plain) !== null || [MULTI, DUBBED, SUBTITLES].some((pattern) => pattern.test(plain));
}

/** A language read only in capitals, which lower case would lose. */
export function isShortLanguageForm(word: string): boolean {
  return Object.hasOwn(SHORT_FORMS, word);
}

/** "Multi-Subs" says nothing about the audio. */
function saysMulti(word: string, next = ""): boolean {
  return MULTI.test(word) && !SUBTITLES.test(next);
}

/** Reads the audio languages a release title names. */
export function readReleaseAudio(title: string): ReleaseAudio {
  const words = withoutAccents(behindTitle(title) ?? "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const subtitles = subtitleLanguages(words);
  const languages = new Set<string>();
  let multi = DUAL_AUDIO.test(title);
  let dubbed = false;
  for (const [index, word] of words.entries()) {
    const next = words[index + 1];
    // An episode called "The French Connection" has no such neighbour.
    if (subtitles.has(index) || !(next === undefined || isMark(next) || isMark(words[index - 1]))) {
      continue;
    }
    const language = languageOf(word);
    if (language !== null) {
      languages.add(language);
      // "German.DL" is German and the original; "WEB-DL" is something else.
      multi ||= /^(?:dl|ml)$/iu.test(next ?? "");
    }
    multi ||= saysMulti(word, next);
    dubbed ||= DUBBED.test(word);
  }
  return { languages: [...languages], multi, dubbed: dubbed && languages.size === 0 && !multi };
}

/** Whether there is more to hear than one language. */
export function hasSeveralLanguages({ languages, multi }: ReleaseAudio): boolean {
  return multi || languages.length > 1;
}

/** The languages for a page, such as "French, English, Multi"; null when none is named. */
export function releaseAudioLabel({ languages, multi }: ReleaseAudio): string | null {
  const names = languages.map((code) => languageName(code) ?? code);
  return names.length > 0 || multi ? [...names, ...(multi ? ["Multi"] : [])].join(", ") : null;
}
