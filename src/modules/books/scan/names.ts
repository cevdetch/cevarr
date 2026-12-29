import path from "node:path";
import { titleKey } from "../../../core/books/merge";
import type { AudioFile } from "../../../core/import/audio/read";
import { albumName } from "../../../core/import/books/audiobook";
import type { BookMetadata } from "../../../core/import/books/reading";
import { statesAuthor, statesTitle } from "../../../core/import/books/verify";
import type { FoundFile } from "../../../core/library/scan/files";

/** One way to read the names of a book. */
export interface NamedBook {
  readonly title: string;
  /** Whoever is named: the author, and for an audiobook perhaps the narrator too. */
  readonly people: readonly string[];
}

export interface BookFiles {
  readonly files: readonly FoundFile[];
  /** The surest first. */
  readonly names: readonly NamedBook[];
  /** As the file states it. */
  readonly language: string | null;
}

const TAG = /\{[^}]*\}|\[[^\]]*\]/gu;
/** "(2021)", "(Unabridged)" and the number Calibre puts behind a title. */
const BRACKETS_AT_END = /(?:\s*\([^()]*\))+$/u;
/** "01 - ", "2021 - ", "Book 3 - ", "2. " */
const NUMBER_IN_FRONT = /^(?:(?:book|vol(?:ume)?\.?)\s*)?\d{1,4}(?:\.\d+)?\s*(?:-\s+|\.\s+|_\s*)(?=\S)/iu;
const KIND_AT_END = /(?:\s*[:\-–,]\s*(?:a novel|a memoir|unabridged|roman|ein roman))+$/iu;
const DASH = /\s+[-–—]\s+/u;

export function stemOf(file: Pick<FoundFile, "relativePath">): string {
  return path.basename(file.relativePath, path.extname(file.relativePath));
}

/** A title without what files and folders add to it. */
export function bareTitle(name: string): string {
  const spaced = /\s/u.test(name) ? name : name.replaceAll(/[._]/gu, " ");
  const bare = spaced.replaceAll(TAG, " ").trim().replace(BRACKETS_AT_END, "").replace(NUMBER_IN_FRONT, "");
  return bare.replace(KIND_AT_END, "").replaceAll(/\s+/gu, " ").trim() || name.trim();
}

/** "Author - Title" as well as "Title - Author"; nothing tells which. */
function eitherWay(name: string): readonly NamedBook[] {
  const [first = "", ...rest] = bareTitle(name).split(DASH);
  const last = rest.at(-1);
  return last === undefined
    ? [{ title: first, people: [] }]
    : [
        { title: rest.join(" - "), people: [first] },
        { title: [first, ...rest.slice(0, -1)].join(" - "), people: [last] },
      ];
}

/** The title in a name that can repeat the author. */
function titledBy(name: string, author: string): NamedBook {
  const parts = bareTitle(name).split(DASH);
  const others = parts.filter((part) => titleKey(part) !== titleKey(author));
  const title = others.length === 0 ? parts.join(" - ") : others.join(" - ");
  return { title: bareTitle(title), people: [author] };
}

/** "Author/Title/file", "Author/Series/Title/file", "Author/file", "Title/file" and "Author - Title". */
function namesInPath(folder: string, stem: string | null): readonly NamedBook[] {
  const folders = folder.split("/").filter((part) => part !== "." && part !== "");
  const [author] = folders;
  const own = folders.at(-1);
  if (author === undefined || own === undefined) {
    return stem === null ? [] : eitherWay(stem);
  }
  const inFile = stem === null ? [] : [titledBy(stem, author)];
  return folders.length > 1 ? [titledBy(own, author), ...inFile] : [...inFile, ...eitherWay(own)];
}

/** What the file says of itself, with the author of its folder when it names none. */
function stated(
  title: string | null,
  people: readonly (string | null | undefined)[],
  inPath: readonly NamedBook[],
): readonly NamedBook[] {
  if (!statesTitle(title)) {
    return [];
  }
  const named = people.filter((name) => statesAuthor(name));
  return [{ title: bareTitle(title), people: named.length > 0 ? named : (inPath[0]?.people ?? []) }];
}

/** How an ebook is named by its own description, or else by where it is. */
export function namesOfEbook(file: FoundFile, metadata: BookMetadata | null): readonly NamedBook[] {
  const inPath = namesInPath(path.posix.dirname(file.relativePath), stemOf(file));
  return [...stated(metadata?.title ?? null, metadata?.authors ?? [], inPath), ...inPath];
}

/** How an audiobook is named by the tags of its files, or else by where they are. */
export function namesOfAudiobook(
  files: readonly { readonly file: FoundFile; readonly audio: AudioFile }[],
  folder: string,
): readonly NamedBook[] {
  const [first] = files;
  if (first === undefined) {
    return [];
  }
  const inPath = namesInPath(folder, files.length === 1 ? stemOf(first.file) : null);
  const { tags } = first.audio;
  const album = albumName(first);
  // The title of one track among others is a chapter.
  const title = album === "" && files.length === 1 ? tags.title : album;
  return [...stated(title, [tags.albumArtist, tags.artist, tags.composer], inPath), ...inPath];
}
