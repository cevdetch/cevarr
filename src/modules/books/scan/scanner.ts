import { BOOK_SOURCE } from "../../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFormat } from "../../../core/books/repository";
import { titleKey } from "../../../core/books/merge";
import { createMediaFilesRepository } from "../../../core/import/repository";
import { toLanguageCode } from "../../../core/languages";
import type { FoundFile } from "../../../core/library/scan/files";
import type { TitleMatch } from "../../../core/library/scan/match";
import { ScanMatchError } from "../../../core/library/scan/scanner";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryScanner, MatchToAdd, ScanSource } from "../../../core/library/scan/scanner";
import { OpenLibraryError } from "../../../core/metadata/open-library";
import type { BooksDeps } from "../../../core/modules";
import type { BookPreview } from "../lookup";
import { createBooksService } from "../service";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AddResult, BooksService } from "../service";
import { defaultLanguage, ORIGINAL_LANGUAGE } from "../settings";
import { matchBook, ownBookId } from "./match";
import type { BookFiles } from "./names";
import { FILES_OF } from "./open";

interface Links {
  readonly db: BooksDeps["db"];
  readonly mediaFiles: ReturnType<typeof createMediaFilesRepository>;
}

interface RatedFile extends FoundFile {
  readonly quality: string | null;
}

/** The language of the files: as they state it, by the edition of their title, or else the usual one. */
function languageOf(book: BookFiles, found: BookPreview, usual: string): string {
  const stated = book.language === null ? null : toLanguageCode(book.language);
  if (stated !== null && stated !== "und" && stated !== "mul") {
    return stated;
  }
  const titles = new Set(book.names.map(({ title }) => titleKey(title)));
  const titled = found.titles.filter(({ title }) => titles.has(titleKey(title))).map(({ language }) => language);
  const [first] = titled;
  if (first !== undefined) {
    return [found.originalLanguage, "en"].find((code) => code !== null && titled.includes(code)) ?? first;
  }
  return usual === ORIGINAL_LANGUAGE && found.originalLanguage === null
    ? (found.languages[0]?.language ?? "en")
    : usual;
}

function sourceOf(format: BookFormat): ScanSource {
  return {
    name: "Open Library",
    files: format === "ebook" ? "ebooks" : "audiobooks",
    failure: (error) =>
      error instanceof OpenLibraryError ? error.message : "Open Library could not be reached. Try again later.",
    link: (providerId) => {
      const own = ownBookId(providerId);
      return own === null ? `https://openlibrary.org/works/${encodeURIComponent(providerId)}` : `/books/${String(own)}`;
    },
  };
}

/** Links files that no item has yet to the item, in one step. */
function linkFiles({ db, mediaFiles }: Links, itemId: number, files: readonly RatedFile[]): void {
  db.transaction((): void => {
    for (const file of files.filter(({ path }) => mediaFiles.findMediaFileByPath(path) === null)) {
      mediaFiles.createMediaFile({
        itemId,
        path: file.path,
        relativePath: file.relativePath,
        size: file.size,
        quality: file.quality,
        codec: null,
        hdr: null,
        language: null,
        releaseGroup: null,
        sourceDownloadId: null,
      });
    }
  })();
}

/** Reads ebooks or audiobooks by what the files say of themselves, or by their names. */
export function bookScanner(context: BooksDeps, format: BookFormat): LibraryScanner {
  const { db, library, settings } = context;
  const service: BooksService = createBooksService(context);
  const { books } = service;
  const mediaFiles = createMediaFilesRepository(db);
  const { kinds, group, open, quality } = FILES_OF[format];

  /** The item of this format of a matched book, when the library has it. */
  function itemOf(providerId: string): number | null {
    const bookId = ownBookId(providerId) ?? books.findBookByProvider(BOOK_SOURCE, providerId)?.id;
    const formats = bookId === undefined ? [] : books.listFormats(bookId);
    return formats.find((row) => row.format === format)?.itemId ?? null;
  }

  function filesOf(providerId: string): readonly string[] {
    const itemId = itemOf(providerId);
    return itemId === null ? [] : mediaFiles.findMediaFilesByItem(itemId).map((file) => file.path);
  }

  async function addItem({ providerId, rootFolderId, monitor, files }: MatchToAdd): Promise<number> {
    const choice = { format, rootFolderId, monitor };
    const own = ownBookId(providerId);
    let result: AddResult;
    if (own === null) {
      const [book = { files, names: [], language: null }] = await open(files);
      result = await service.addBook({
        providerId,
        language: (found) => languageOf(book, found, defaultLanguage(settings)),
        formats: [choice],
        search: false,
      });
    } else {
      result = service.addFormat(own, choice, { search: false });
    }
    const itemId = result.ok ? result.itemIds[0] : undefined;
    if (itemId === undefined) {
      throw new ScanMatchError(result.ok ? "The book was not added." : result.reason);
    }
    return itemId;
  }

  async function add(match: MatchToAdd): Promise<number> {
    const { providerId, title, files, rootFolderId } = match;
    const paths = new Set(files.map((file) => file.path));
    if (filesOf(providerId).some((path) => !paths.has(path))) {
      throw new ScanMatchError(`"${title}" has files already.`);
    }
    const rated = files.map(({ path, relativePath, size }) => ({
      path,
      relativePath,
      size,
      quality: quality({ path, relativePath, size }),
    }));
    const itemId = itemOf(providerId) ?? (await addItem(match));
    if (library.findItemById(itemId)?.rootFolderId === null && rootFolderId !== null) {
      library.updateItemRootFolder(itemId, rootFolderId);
    }
    linkFiles({ db, mediaFiles }, itemId, rated);

    return itemId;
  }

  return {
    source: sourceOf(format),
    kinds,
    group,
    open: async ({ files }) => {
      const found = await open(files);
      return found.map((book) => ({
        title: book.names[0]?.title ?? "",
        files: book.files,
        match: async (): Promise<TitleMatch | null> => {
          const match = await matchBook(service, book);
          return match === null ? null : { ...match, sure: match.sure && filesOf(match.providerId).length === 0 };
        },
      }));
    },
    add,
  };
}
