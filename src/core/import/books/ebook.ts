/* eslint-disable import/max-dependencies -- one reader per format */
import path from "node:path";
import type { QualityProfile } from "../../releases/types";
import type { BookFacts } from "../../releases/books";
import { titleWords } from "../../releases/books/words";
import { ImportWaitsError } from "../audio/album";
import { ConfirmableImportError } from "../audio/confirmable-import-error";
import type { DownloadFile } from "./collect";
import { readEpub } from "./epub";
import { readMobi } from "./mobi";
import { readPdf } from "./pdf";
import type { BookMetadata, BookReading } from "./reading";
import { contradiction, fitsByName, namesBook, statesTitle } from "./verify";

export const EBOOK_EXTENSIONS: ReadonlySet<string> = new Set(["epub", "azw3", "azw", "mobi", "pdf"]);

/** Words of a file name that tell formats of one book apart. */
const FORMAT_WORDS: ReadonlySet<string> = new Set([...EBOOK_EXTENSIONS, "retail"]);

export interface ChosenFile {
  readonly file: DownloadFile;
  readonly quality: string;
}

interface Candidate {
  readonly file: DownloadFile;
  readonly reading: BookReading;
}

/** Reads what an ebook says of itself, by the format its extension names. */
export function readBook(file: Pick<DownloadFile, "path" | "extension">): BookReading {
  if (file.extension === "epub") {
    return readEpub(file.path);
  }
  return file.extension === "pdf" ? readPdf(file.path) : readMobi(file.path);
}

function stemOf({ name }: DownloadFile): string {
  return path.basename(name, path.extname(name));
}

/** The words of a file name that all formats of one book share. */
export function bookWords(stem: string): string {
  return titleWords(stem)
    .filter((word) => !FORMAT_WORDS.has(word))
    .join(" ");
}

/** The quality of a format, as Cevarr names it. */
export function ebookQuality(format: string): string {
  return `${format} Ebook`;
}

function titleOf({ reading }: Candidate): string | null {
  return reading.ok ? (reading.metadata?.title ?? null) : null;
}

/** Whether all files are one book: named alike, or naming the same title. */
function isOneBook(candidates: readonly Candidate[]): boolean {
  const stems = new Set(candidates.map(({ file }) => bookWords(stemOf(file))));
  const titles = candidates.map((candidate) => titleWords(titleOf(candidate) ?? "").join(" "));
  return stems.size === 1 || (new Set(titles).size === 1 && titles[0] !== "");
}

function candidatesFor(candidates: readonly Candidate[], facts: BookFacts): readonly Candidate[] {
  if (isOneBook(candidates)) {
    return candidates;
  }
  const matching = candidates.filter((candidate) => {
    const { size } = candidate.file;
    const title = titleOf(candidate);
    return namesBook(stemOf(candidate.file), facts, size) || (title !== null && namesBook(title, facts, size));
  });
  if (matching.length === 0) {
    throw new ImportWaitsError(["The download holds several books, and none of them is clearly this one."]);
  }
  return matching;
}

/** Where the format stands in the profile, best first; -1 when it is not allowed. */
function rankOf({ extension }: DownloadFile, { qualities }: QualityProfile): number {
  // An .azw file holds either format; its header says which once it is read.
  const formats = extension === "azw" ? ["AZW3", "MOBI"] : [extension.toUpperCase()];
  return qualities.findIndex((quality) => formats.includes(quality.resolution));
}

export interface EbookWanted {
  readonly facts: BookFacts;
  readonly profile: QualityProfile;
  readonly releaseTitle: string;
  /** The admin has seen the doubt and wants the file. */
  readonly confirmed: boolean;
}

/** Why the file may not be this book, or null. */
function doubtOf(
  file: DownloadFile,
  metadata: BookMetadata | null,
  { facts, releaseTitle }: EbookWanted,
): string | null {
  const against = metadata === null ? null : contradiction(metadata, facts, file.size);
  if (against !== null || statesTitle(metadata?.title ?? null)) {
    return against;
  }
  // A file that does not state its title has only names to go by.
  return fitsByName({ file: stemOf(file), release: releaseTitle }, facts, file.size)
    ? null
    : `"${file.name}" does not state its title, and neither its name nor the download's names this book.`;
}

/** The one file to import: the best the profile allows of the files of this book. */
export function chooseEbook(files: readonly DownloadFile[], wanted: EbookWanted): ChosenFile {
  const { facts, profile, confirmed } = wanted;
  const candidates = files.map((file) => ({ file, reading: readBook(file) }));
  const ranked = candidatesFor(candidates, facts)
    .filter(({ file }) => rankOf(file, profile) >= 0)
    .toSorted((left, right) => rankOf(left.file, profile) - rankOf(right.file, profile));
  const chosen = ranked.find(({ reading }) => reading.ok);
  if (chosen === undefined || !chosen.reading.ok) {
    const [first] = ranked;
    throw new ImportWaitsError([
      first !== undefined && !first.reading.ok
        ? first.reading.reason
        : "The quality profile allows none of the formats in this download.",
    ]);
  }
  const { metadata, quality } = chosen.reading;
  const doubt = confirmed ? null : doubtOf(chosen.file, metadata, wanted);
  if (doubt !== null) {
    throw new ConfirmableImportError([doubt]);
  }
  return { file: chosen.file, quality: ebookQuality(quality) };
}
