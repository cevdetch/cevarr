import { decodeEntities, tokenize } from "../music-tokens";
import type { Token } from "../music-tokens";

export type Word = Token;

export interface Reading {
  /** The title decoded and tidied, bitrates and sample rates taken out. */
  readonly text: string;
  readonly words: readonly Word[];
  readonly bitrateKbps: number | null;
  /** A bitrate or a sample rate was named. */
  readonly rated: boolean;
  readonly truncated: boolean;
}

const BITRATE = /(?<![\p{L}\d.])(?<rate>\d{2,3}(?:\.\d+)?) ?(?:kbps|kbit|kb\/s|k(?![\p{L}\d]))/giu;
const SAMPLE_RATE = /(?<![\d.])\d{1,3}(?:\.\d+)? ?khz/giu;

function tidy(title: string): string {
  // Some indexers escape twice, and some drop the "&#" of an escaped apostrophe.
  return (
    decodeEntities(decodeEntities(title))
      .replaceAll("_", " ")
      // Only from the first space of a run, or a long run is read over and over.
      .replaceAll(/(?<! ) +039 +s\b/gu, "s")
      .replaceAll(/\b039\b/gu, " ")
      .replaceAll(/(?<=\p{L})['’‘ʼ`´](?=\p{L})/gu, "")
      .replaceAll(/(?<=\p{L}{2}) s(?![\p{L}\p{N}])/gu, "s")
      .replaceAll("ı", "i")
  );
}

function isCutOff(text: string): boolean {
  const opened = text.match(/[([{]/gu)?.length ?? 0;
  const closed = text.match(/[)\]}]/gu)?.length ?? 0;
  const end = text.trimEnd();
  return end.endsWith("..") || end.endsWith("…") || opened > closed;
}

export function readTitle(title: string): Reading {
  const tidied = tidy(title);
  const rate = [...tidied.matchAll(BITRATE)][0]?.groups?.rate;
  const text = tidied.replaceAll(BITRATE, " ").replaceAll(SAMPLE_RATE, " ");
  const words: Word[] = [];
  for (const word of tokenize(text)) {
    // "ve" is the Turkish "and".
    words.push(
      word.text === "ve"
        ? { text: "and", gap: word.gap, bracketed: word.bracketed, block: word.block }
        : word,
    );
  }
  return {
    text,
    words,
    bitrateKbps: rate === undefined ? null : Math.round(Number(rate)),
    rated: text !== tidied,
    truncated: isCutOff(tidied),
  };
}

/** The words of a name or title from the catalogue, spelled as those of a release are. */
export function wordsOf(value: string): string[] {
  const texts: string[] = [];
  for (const word of readTitle(value).words) {
    if (word.text !== "+") {
      texts.push(word.text);
    }
  }
  return texts;
}

/** A title's words without its leading article. */
export function titleWords(title: string): string[] {
  const words = wordsOf(title);
  return words.length > 1 && /^(?:the|a|an)$/u.test(words[0] ?? "") ? words.slice(1) : words;
}

/** Where a run of words starts, each place it appears. */
export function runsOf(words: readonly Word[], wanted: readonly string[]): number[] {
  const starts: number[] = [];
  for (let start = 0; wanted.length > 0 && start + wanted.length <= words.length; start += 1) {
    if (wanted.every((text, offset) => words.at(start + offset)?.text === text)) {
      starts.push(start);
    }
  }
  return starts;
}

export function span(start: number, length: number): number[] {
  return Array.from({ length }, (_value, offset) => start + offset);
}
