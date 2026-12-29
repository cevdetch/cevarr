import { languageName } from "../../languages";
import { isYear } from "../music-tokens";
import type { Quality } from "../types";
import { readLanguages } from "./languages";
import { AUDIOBOOK_QUALITIES, EBOOK_QUALITIES } from "./quality";
import {
  AUDIO_WORDS,
  EBOOK_WORDS,
  positionsOf,
  readNarrator,
  readPack,
  readVolumes,
} from "./signs";
import type { BookKind, ParsedBookRelease } from "./types";
import { readTitle, span } from "./words";
import type { Reading } from "./words";

const MB = 1024 * 1024;

export interface KindReading {
  readonly kind: BookKind;
  /** The name said so itself; otherwise the category and size did. */
  readonly stated: boolean;
}

function readKind(
  { words, rated }: Reading,
  size: number,
  categories: readonly number[],
): KindReading {
  const all = span(0, words.length);
  const ebook = positionsOf(words, all, EBOOK_WORDS).length > 0;
  const audio = rated || positionsOf(words, all, AUDIO_WORDS).length > 0;
  if (ebook || audio) {
    let kind: BookKind = audio ? "audiobook" : "ebook";
    if (ebook && audio) {
      kind = "both";
    }
    return { kind, stated: true };
  }
  if (categories.includes(3030) && size >= 60 * MB) {
    return { kind: "audiobook", stated: false };
  }
  const small = categories.includes(7020) && size <= 30 * MB;
  return { kind: small ? "ebook" : "unknown", stated: false };
}

/** Formats that a name can give but an import does not place. */
const NOT_TAKEN = ["fb2", "rtf", "txt", "djvu"];

function readQuality({ words }: Reading, { kind, stated }: KindReading): Quality | null {
  const named = new Set(words.map((word) => word.text));
  // A bare "azw" is the same Kindle file as far as the ladder goes.
  const has = (format: string): boolean =>
    named.has(format.toLowerCase()) || (format === "AZW3" && named.has("azw"));
  if (kind === "audiobook") {
    return (
      AUDIOBOOK_QUALITIES.find(({ resolution }) => has(resolution)) ??
      AUDIOBOOK_QUALITIES.at(-1) ??
      null
    );
  }
  if (kind !== "ebook" || !stated) {
    return null;
  }
  const format = EBOOK_QUALITIES.find(({ resolution }) => has(resolution));
  return format ?? (NOT_TAKEN.some((word) => has(word)) ? null : (EBOOK_QUALITIES.at(-1) ?? null));
}

function readYear({ words }: Reading): number | null {
  const years = words.filter((word) => isYear(word.text));
  const year = years.find((word) => word.bracketed) ?? years[0];
  return year === undefined ? null : Number(year.text);
}

// A scene name ends in "-GROUP" straight behind its format.
function releaseGroup(text: string): string | null {
  const group =
    /(?:epub|mobi|azw3|pdf|ebook|retail|m4b|mp3|audiobook)-(?<group>[a-z\d]{2,})\s*$/iu.exec(text)
      ?.groups?.group;
  return group === undefined || /^(?:epub|mobi|azw3|pdf|m4b|mp3|retail)$/iu.test(group)
    ? null
    : group;
}

export interface BookReading {
  readonly reading: Reading;
  readonly kind: KindReading;
  readonly parsed: ParsedBookRelease;
}

export function readBookRelease(
  title: string,
  size: number,
  categories: readonly number[],
): BookReading {
  const reading = readTitle(title);
  const { words, text } = reading;
  const all = span(0, words.length);
  const kind = readKind(reading, size, categories);
  const quality = readQuality(reading, kind);
  const languages = readLanguages(text, words, all);
  const [first] = languages.named;
  const narrator = readNarrator(words).positions;
  const braced = /\{(?<name>\p{L}[^{}\d]*)\}/u.exec(text)?.groups?.name?.trim();
  // The words are folded; the narrator is shown as the release spells it.
  const spoken = /(?:read|narrated|narration) by +(?<name>[^-–|,()[\]{}]+)/iu
    .exec(text)
    ?.groups?.name?.trim()
    .split(/\s+/u)
    .slice(0, narrator.length)
    .join(" ");
  const named = new Set(words.map((word) => word.text));
  const language = languages.multi ? "MULTI" : languageName(first ?? "");
  const parsed: ParsedBookRelease = {
    title,
    resolution: quality?.resolution ?? null,
    source: quality?.source ?? null,
    codec: quality === null || quality.resolution === "Unstated" ? null : quality.resolution,
    hdr: null,
    language: language ?? null,
    audio: { languages: languages.named, multi: languages.multi, dubbed: false },
    releaseGroup: releaseGroup(text),
    season: null,
    episode: null,
    year: readYear(reading),
    proper: named.has("proper"),
    repack: named.has("repack"),
    kind: kind.kind,
    quality,
    bitrateKbps: reading.bitrateKbps,
    narrator: spoken === undefined || spoken === "" ? (braced ?? null) : spoken,
    seriesNumber: readVolumes(words, all)[0]?.number ?? null,
    pack: readPack(words, all) !== null,
    abridged: named.has("abridged"),
    truncated: reading.truncated,
  };
  return { reading, kind, parsed };
}

export function parseBookRelease(
  title: string,
  { size, categories }: { readonly size: number; readonly categories: readonly number[] },
): ParsedBookRelease {
  return readBookRelease(title, size, categories).parsed;
}
