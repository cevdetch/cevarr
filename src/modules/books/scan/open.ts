import path from "node:path";
import type { BookFormat } from "../../../core/books/repository";
import { isSampleName } from "../../../core/import/audio/collect";
import { readAudio } from "../../../core/import/audio/read";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AudioFile } from "../../../core/import/audio/read";
import { albumName, AUDIOBOOK_EXTENSIONS, audiobookQuality, bookFolder } from "../../../core/import/books/audiobook";
import { bookWords, EBOOK_EXTENSIONS, ebookQuality, readBook } from "../../../core/import/books/ebook";
import type { FileKinds, FoundFile } from "../../../core/library/scan/files";
import type { FoundTitle } from "../../../core/library/scan/titles";
import { bareTitle, namesOfAudiobook, namesOfEbook, stemOf } from "./names";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFiles } from "./names";

/** How the files of one format become books. */
export interface FormatFiles {
  readonly kinds: FileKinds;
  readonly group: (files: readonly FoundFile[]) => readonly FoundTitle[];
  readonly open: (files: readonly FoundFile[]) => Promise<readonly BookFiles[]>;
  /** Null for a file that cannot be read. */
  readonly quality: (file: FoundFile) => string | null;
}

interface Heard {
  readonly file: FoundFile;
  readonly audio: AudioFile;
}

function extensionOf(name: string): string {
  return path.extname(name).slice(1).toLowerCase();
}

function kindsOf(extensions: ReadonlySet<string>): FileKinds {
  return {
    isWanted: (name) => !name.startsWith(".") && extensions.has(extensionOf(name)),
    isExtra: (relativePath) => relativePath.split("/").some((part) => part.startsWith(".") || isSampleName(part)),
  };
}

function groupsBy(files: readonly FoundFile[], keyOf: (file: FoundFile) => string): readonly FoundTitle[] {
  return [...Map.groupBy(files, keyOf).entries()].map(([key, inside]) => ({
    title: bareTitle(path.posix.basename(key)),
    year: null,
    files: inside,
  }));
}

function folderOf({ relativePath }: FoundFile): string {
  return bookFolder({ folder: path.posix.dirname(relativePath) });
}

/** The formats of one book stand beside each other under one name. */
const ebooks: FormatFiles = {
  kinds: kindsOf(EBOOK_EXTENSIONS),
  group: (files) =>
    groupsBy(files, (file) => {
      const stem = stemOf(file);
      return path.posix.join(path.posix.dirname(file.relativePath), bookWords(stem) || stem);
    }),
  open: async (files) => {
    await Promise.resolve();
    const read = files.map((file) => ({
      file,
      reading: readBook({ path: file.path, extension: extensionOf(file.path) }),
    }));
    const best = read.find(({ reading }) => reading.ok && (reading.metadata?.title ?? "") !== "") ?? read[0];
    if (best === undefined) {
      return [];
    }
    const metadata = best.reading.ok ? best.reading.metadata : null;
    return [{ files, names: namesOfEbook(best.file, metadata), language: metadata?.language ?? null }];
  },
  quality: (file) => {
    const reading = readBook({ path: file.path, extension: extensionOf(file.path) });
    return reading.ok ? ebookQuality(reading.quality) : null;
  },
};

/** What parts without an album tag have in common; an M4B is most often a book of its own. */
function untaggedKey(file: FoundFile): string {
  const isWhole = extensionOf(file.path) === "m4b" || folderOf(file) === ".";
  return isWhole ? `file ${stemOf(file).replace(/[\s._-]*\d{1,3}$/u, "")}` : "";
}

/** The books in one folder, by their album tags. */
function splitBooks(heard: readonly Heard[]): readonly (readonly Heard[])[] {
  const albums = Map.groupBy(heard, (part) => albumName(part).toLowerCase());
  const untagged = albums.get("") ?? [];
  albums.delete("");
  const [only, ...more] = albums.values();
  if (
    only !== undefined &&
    more.length === 0 &&
    folderOf(only[0]?.file ?? { path: "", relativePath: "", size: 0 }) !== "."
  ) {
    return [[...only, ...untagged]];
  }
  return [...albums.values(), ...Map.groupBy(untagged, ({ file }) => untaggedKey(file)).values()];
}

const audiobooks: FormatFiles = {
  kinds: kindsOf(AUDIOBOOK_EXTENSIONS),
  group: (files) => groupsBy(files, (file) => folderOf(file)),
  open: async (files) => {
    const heard: Heard[] = [];
    for (const file of files) {
      // eslint-disable-next-line no-await-in-loop -- one file at a time is easier on the disk
      heard.push({ file, audio: await readAudio(file.path) });
    }
    return splitBooks(heard).map((parts) => ({
      files: parts.map(({ file }) => file),
      names: namesOfAudiobook(parts, parts[0] === undefined ? "." : folderOf(parts[0].file)),
      language: null,
    }));
  },
  quality: (file) => audiobookQuality(extensionOf(file.path)),
};

export const FILES_OF: Readonly<Record<BookFormat, FormatFiles>> = { ebook: ebooks, audiobook: audiobooks };
