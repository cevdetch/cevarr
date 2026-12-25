/* eslint-disable import/max-dependencies -- joins files, checks, names and sidecars */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, rmdirSync, unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BooksRepository } from "../../books/repository";
import { libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import { removeBookFolder } from "../../library/folders";
import type { ItemRow } from "../../library/repository";
import type { Logger } from "../../logging";
import type { BookCovers } from "../../books/covers";
import { toBookFacts } from "../../releases/matching";
import { defaultProfileFor } from "../../releases/quality";
import { createReleasesRepository } from "../../releases/repository";
import { ImportWaitsError } from "../audio/album";
import { leftovers } from "../journal";
import { buildDestinationPath } from "../naming";
import type { Placement, PlacementPlan, Sidecar } from "../planner";
import { createMediaFilesRepository } from "../repository";
import type { ImportMode } from "../types";
import { AUDIOBOOK_EXTENSIONS, chooseAudiobook } from "./audiobook";
import { collectFiles } from "./collect";
import type { DownloadFile } from "./collect";
import { downloadCover } from "./cover";
import { chooseEbook, EBOOK_EXTENSIONS } from "./ebook";
import type { ChosenFile } from "./ebook";
import { assertNoForeignBook, placedApart } from "./folder";
import { bookPaths } from "./layout";
import { readAtMost } from "./limits";
import { bookOpf } from "./opf";
import {
  COVER_NAME,
  coverHash,
  digestOf,
  markedOpf,
  MOST_COVER_BYTES,
  namesIn,
  OPF_NAME,
  ownSidecars,
} from "./sidecars";
import type { CoverRecord } from "./sidecars";

const PROGRAMS: ReadonlySet<string> = new Set(
  (
    "apk app appimage bat bin cmd com cpl deb dll dmg exe hta jar js jse lnk msi msp pif pkg pl " +
    "ps1 py rb reg rpm run scr sh bash so vb vbe vbs wsf wsh"
  ).split(" "),
);
const ARCHIVE = /^(?:rar|zip|7z|tar|gz|bz2|xz|r\d\d)$/u;
/** Formats that are protected by design. */
const LOCKED: ReadonlySet<string> = new Set(["acsm", "aax", "aaxc", "aa"]);

export interface BookImporter {
  readonly plan: (input: {
    readonly item: ItemRow;
    readonly module: LibraryModule;
    readonly sourcePath: string;
    readonly rootFolder: string;
    readonly mode: ImportMode;
    /** The download's name. */
    readonly releaseTitle: string;
    /** The admin has seen why the files may not be this book and wants them. */
    readonly confirmed?: boolean;
  }) => Promise<PlacementPlan>;
}

export interface BookImporterDeps {
  readonly db: Database;
  readonly books: BooksRepository;
  readonly covers?: BookCovers;
  readonly logger?: Logger;
}

/** The files a book can be made of, or the reason there are none to take. */
function bookFiles(
  files: readonly DownloadFile[],
  extensions: ReadonlySet<string>,
): readonly DownloadFile[] {
  const program = files.find((file) => PROGRAMS.has(file.extension));
  if (program !== undefined) {
    throw new ImportWaitsError([
      `The download is refused: it holds a program or script, "${program.relativePath}".`,
    ]);
  }
  const visible = files.filter((file) => !file.hidden);
  const usable = visible.filter((file) => extensions.has(file.extension));
  if (usable.length > 0) {
    return usable;
  }
  if (visible.some((file) => LOCKED.has(file.extension))) {
    throw new ImportWaitsError(["The download is protected with DRM. Protection is not removed."]);
  }
  if (visible.some((file) => ARCHIVE.test(file.extension))) {
    throw new ImportWaitsError(["The download is packed in an archive, which is not unpacked."]);
  }
  throw new ImportWaitsError([
    `The download holds no ${extensions === EBOOK_EXTENSIONS ? "ebook" : "audio"} files.`,
  ]);
}

/** Takes away the folders this import made, when nothing stayed in them. */
function removeEmpty(folders: readonly string[]): void {
  for (const folder of folders) {
    try {
      rmdirSync(folder);
    } catch {
      // Not empty, or never made.
    }
  }
}

/** The folders up to the root that are not there yet, deepest first. */
function missingFolders(folder: string, root: string): readonly string[] {
  const missing: string[] = [];
  for (let at = folder; at !== path.dirname(at) && !existsSync(at); at = path.dirname(at)) {
    missing.push(at);
  }
  return missing.filter((at) => at !== path.resolve(root));
}

function factsOf(books: Readonly<BooksRepository>, itemId: number): ReturnType<typeof toBookFacts> {
  const stored = books.bookFacts(itemId);
  if (stored === null) {
    throw new Error(`Item ${String(itemId)} is not a book`);
  }
  return toBookFacts(stored);
}

async function chosenFiles(
  // eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
  { db, books }: Readonly<BookImporterDeps>,
  { item, module, releaseTitle, confirmed = false }: Readonly<Parameters<BookImporter["plan"]>[0]>,
  files: readonly DownloadFile[],
): Promise<readonly ChosenFile[]> {
  const facts = factsOf(books, item.id);
  const profile =
    createReleasesRepository(db).findItemQualityProfile(item.id) ?? defaultProfileFor(module);
  if (libraryFor(module).media === "speech") {
    const parts = await chooseAudiobook(bookFiles(files, AUDIOBOOK_EXTENSIONS), {
      facts,
      profile,
      releaseTitle,
      confirmed,
    });
    return parts;
  }
  const wanted = { facts, profile, releaseTitle, confirmed };
  return [chooseEbook(bookFiles(files, EBOOK_EXTENSIONS), wanted)];
}

interface Cover extends CoverRecord {
  readonly bytes: Uint8Array;
}

/** The source's cover, else one that came with the download. A book may have none. */
async function coverFor(
  // eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
  { covers, logger }: Readonly<BookImporterDeps>,
  { itemId, coverId }: { readonly itemId: number; readonly coverId: number | null },
  files: readonly DownloadFile[],
): Promise<Cover | null> {
  try {
    const stored = coverId === null ? null : await covers?.coverFor(coverId);
    const found =
      stored === undefined || stored === null
        ? downloadCover(files)
        : { path: stored, extension: path.extname(stored).slice(1) };
    if (found === null) {
      return null;
    }
    const bytes = readAtMost(found.path, MOST_COVER_BYTES);
    return bytes === null
      ? null
      : { name: `cover.${found.extension}`, hash: digestOf(bytes), bytes };
  } catch (error) {
    logger?.warn("book cover not added", {
      itemId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

interface Sidecars {
  readonly sidecars: readonly Sidecar[];
  /** An earlier cover of Cevarr's that the new one does not overwrite. */
  readonly stale: CoverRecord | null;
}

/** Whether the folder has a cover Cevarr cannot prove it wrote. */
function hasUsersCover(folder: string, own: CoverRecord | null): boolean {
  return namesIn(folder).some((name) => COVER_NAME.test(name) && name !== own?.name);
}

/** The metadata and cover to write; the user's own are left alone and nothing replaces them. */
async function sidecarsOf(
  // eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
  deps: Readonly<BookImporterDeps>,
  {
    item,
    files,
    folder,
  }: {
    readonly item: Readonly<ItemRow>;
    readonly files: readonly DownloadFile[];
    readonly folder: string;
  },
): Promise<Sidecars> {
  const { books } = deps;
  const format = books.findFormat(item.id);
  const book = format === null ? null : books.findBook(format.bookId);
  if (book === null) {
    throw new Error(`Item ${String(item.id)} is not a book`);
  }
  // Fetched before the folder is looked at, which may change while this waits.
  const found = await coverFor(deps, { itemId: item.id, coverId: book.coverId }, files);
  const own = ownSidecars(folder);
  const opfPath = path.join(folder, OPF_NAME);
  // A cover beside metadata that is not ours could not be told apart later.
  if (own.names.length === 0 && lstatSync(opfPath, { throwIfNoEntry: false }) !== undefined) {
    return { sidecars: [], stale: null };
  }
  const cover = hasUsersCover(folder, own.cover) ? null : found;
  const authors = factsOf(books, item.id).authors.map((author) => author.name);
  const document = markedOpf(bookOpf(book, item.title, authors), cover ?? own.cover);
  const opf: Sidecar = {
    destinationPath: opfPath,
    write: async (target): Promise<void> => {
      await writeFile(target, document, { flag: "wx" });
    },
  };
  if (cover === null) {
    return { sidecars: [opf], stale: null };
  }
  const added: Sidecar = {
    destinationPath: path.join(folder, cover.name),
    write: async (target): Promise<void> => {
      await writeFile(target, cover.bytes, { flag: "wx" });
    },
  };
  const old = own.cover?.name === cover.name ? null : own.cover;
  // The metadata goes first: a cover placed without it would pass for the user's.
  return { sidecars: [opf, added], stale: old };
}

/** Removes what cut off imports of the item left that this one does not write over. */
function removeLeftovers(
  db: Readonly<Database>,
  { folder, itemId }: { readonly folder: string; readonly itemId: number },
  placements: readonly Placement[],
): void {
  const mediaFiles = createMediaFilesRepository(db);
  const wanted = new Set(placements.map(({ destinationPath }) => destinationPath));
  for (const file of leftovers(db, folder, itemId)) {
    const name = path.basename(file);
    const isSidecar = name === OPF_NAME || COVER_NAME.test(name);
    if (!isSidecar && !wanted.has(file) && mediaFiles.findMediaFileByPath(file) === null) {
      unlinkSync(file);
    }
  }
}

/** The sidecars that stay as they are, because the user's are there by now. */
function keptSidecars(folder: string, sidecars: readonly Sidecar[]): ReadonlySet<string> {
  const own = ownSidecars(folder);
  const opfPath = path.join(folder, OPF_NAME);
  const isUsersOpf =
    !own.names.includes(OPF_NAME) && lstatSync(opfPath, { throwIfNoEntry: false }) !== undefined;
  const isUsersCover = hasUsersCover(folder, own.cover);
  return new Set(
    sidecars
      .map(({ destinationPath }) => destinationPath)
      .filter((destination) => isUsersOpf || (isUsersCover && destination !== opfPath)),
  );
}

/** An earlier cover of another type, and folders the earlier files left behind. */
function tidy(
  logger: Readonly<Logger> | undefined,
  { stale, folder }: { readonly stale: CoverRecord | null; readonly folder: string },
  { oldFolders, root }: { readonly oldFolders: ReadonlySet<string>; readonly root: string },
): void {
  try {
    // Still Cevarr's: looked at and removed with nothing between.
    if (stale !== null && coverHash(path.join(folder, stale.name)) === stale.hash) {
      unlinkSync(path.join(folder, stale.name));
    }
  } catch (error) {
    logger?.warn("old book cover not removed", {
      folder,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  for (const old of oldFolders) {
    if (old !== folder) {
      removeBookFolder(old, root);
    }
  }
}

async function planBook(
  // eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
  deps: Readonly<BookImporterDeps>,
  input: Parameters<BookImporter["plan"]>[0],
): Promise<PlacementPlan> {
  const { db, books, logger } = deps;
  const { item, module, sourcePath, rootFolder, mode } = input;
  const files = await collectFiles(sourcePath);
  const chosen = await chosenFiles(deps, input, files);
  const format = books.findFormat(item.id);
  const book = format === null ? null : books.findBook(format.bookId);
  const usual = bookPaths(
    item.title,
    factsOf(books, item.id),
    chosen.map(({ file }) => file.extension),
  );
  const names = placedApart(db, usual, {
    itemId: item.id,
    root: rootFolder,
    title: item.title,
    year: book?.firstPublished ?? item.year,
  });
  const placements = chosen.map(({ file, quality }, index): Placement => {
    const relativePath = names[index] ?? "";
    return {
      sourcePath: file.path,
      destinationPath: buildDestinationPath(rootFolder, relativePath),
      relativePath,
      mode,
      quality,
      episodeIds: [],
    };
  });
  const folder = path.dirname(placements[0]?.destinationPath ?? rootFolder);
  const assertFree = (): void => {
    assertNoForeignBook(
      db,
      { itemId: item.id, folder },
      {
        extensions: libraryFor(module).media === "speech" ? AUDIOBOOK_EXTENSIONS : EBOOK_EXTENSIONS,
        sources: chosen.map(({ file }) => file.path),
      },
    );
  };
  assertFree();
  const { sidecars, stale } = await sidecarsOf(deps, { item, files, folder });
  const created = missingFolders(folder, rootFolder);
  const oldFolders = new Set(
    createMediaFilesRepository(db)
      .findMediaFilesByItem(item.id)
      .map((file) => path.dirname(file.path)),
  );
  return {
    placements,
    sidecars,
    journal: folder,
    recheck: (): ReadonlySet<string> => {
      assertFree();
      removeLeftovers(db, { folder, itemId: item.id }, placements);
      return keptSidecars(folder, sidecars);
    },
    discard: (): void => {
      removeEmpty(created);
    },
    finish: async (): Promise<void> => {
      tidy(logger, { stale, folder }, { oldFolders, root: rootFolder });
      await Promise.resolve();
    },
  };
}

// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
export function createBookImporter(deps: Readonly<BookImporterDeps>): BookImporter {
  // eslint-disable-next-line eslint/require-await -- hands planBook's promise to the caller
  return { plan: async (input): Promise<PlacementPlan> => planBook(deps, input) };
}

/** Plans with the importer the app was set up with. */
export async function planWithBooks(
  books: BookImporter | undefined,
  input: Parameters<BookImporter["plan"]>[0],
): Promise<PlacementPlan> {
  if (books === undefined) {
    throw new Error("Book imports are not set up");
  }
  const plan = await books.plan(input);
  return plan;
}
