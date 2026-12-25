import type { ParsedRelease, Quality } from "../types";

export type BookFormat = "ebook" | "audiobook";

export interface BookAuthor {
  readonly name: string;
  readonly aliases: readonly string[];
}

export interface BookFacts {
  /** Titles accepted in the book's language, the main one first. */
  readonly titles: readonly string[];
  readonly subtitles: readonly string[];
  /** Titles in other languages; languages are ISO 639-1 codes. */
  readonly otherLanguageTitles: readonly { readonly title: string; readonly language: string }[];
  readonly authors: readonly BookAuthor[];
  readonly series: { readonly name: string; readonly position: number | null } | null;
  /** The language the book is wanted in, as an ISO 639-1 code. */
  readonly language: string;
  readonly englishTitle: string | null;
  readonly format: BookFormat;
  /** Other titles by the same authors. */
  readonly otherTitles: readonly string[];
}

export interface BookReleaseInput {
  readonly title: string;
  /** In bytes. */
  readonly size: number;
  /** Every standard Torznab category the indexer gave. */
  readonly categories: readonly number[];
}

/** "both" names an ebook and an audiobook; "unknown" names neither and its size does not tell. */
export type BookKind = BookFormat | "both" | "unknown";

export interface ParsedBookRelease extends ParsedRelease {
  readonly kind: BookKind;
  /** The best quality the release offers, null when its format is unknown or not taken. */
  readonly quality: Quality | null;
  readonly bitrateKbps: number | null;
  readonly narrator: string | null;
  readonly seriesNumber: number | null;
  readonly pack: boolean;
  readonly abridged: boolean;
  /** The indexer cut the title off. */
  readonly truncated: boolean;
}

export interface BookMatch {
  readonly verdict: "match" | "unsure" | "no";
  /** A short sentence for the interface, null for a match. */
  readonly reason: string | null;
  readonly parsed: ParsedBookRelease;
}
