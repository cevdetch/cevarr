/* eslint-disable import/max-dependencies -- wires the services under test */
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createDownloadRepository,
  createImportPipeline,
  createLibraryRepository,
  createMediaFilesRepository,
  createSettingsService,
  runMigrations,
} from "../../src/core";
import type {
  DownloadRepository,
  ImportFs,
  ImportPipeline,
  ImportResult,
  ItemRow,
  LibraryRepository,
  MediaFileRow,
  PublishEvent,
  SettingsService,
} from "../../src/core";
import {
  BOOK_PROVIDER,
  bookProviderId,
  createBooksRepository,
} from "../../src/core/books/repository";
import { createBookImporter } from "../../src/core/import/books/importer";
import { libraryFor } from "../../src/core/libraries";
import { removeItem } from "../../src/core/library/removal";
import type { RemoveItemDeps } from "../../src/core/library/removal";
import { createTestDatabase } from "./database";
import type { TestDatabase } from "./database";
import { loadCoreMigrations } from "./migrations";

const databases: TestDatabase[] = [];

export function closeDatabases(): void {
  for (const database of databases.splice(0)) {
    database.close();
  }
}

export const TITLE = "Kürk Mantolu Madonna";
export const AUTHOR = "Sabahattin Ali";
export const JPEG = Uint8Array.from([255, 216, 255, 224, 0, 16]);
export const OWN = { title: TITLE, authors: [AUTHOR], language: "tr" };
export const LONG = { seconds: 700 };

export type Files = Readonly<Record<string, Readonly<Uint8Array>>>;

export interface ImportExtra {
  readonly item?: ItemRow;
  readonly releaseTitle?: string;
  readonly replaceBetter?: boolean;
  readonly confirmed?: boolean;
  readonly mode?: "copy" | "hardlink" | "move";
}

export interface Setup {
  readonly db: TestDatabase["db"];
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly settings: SettingsService;
  readonly item: ItemRow;
  readonly pipeline: ImportPipeline;
  readonly root: string;
  readonly download: (
    files: Readonly<Files>,
    extra?: Pick<ImportExtra, "item" | "releaseTitle">,
  ) => { readonly id: number; readonly folder: string };
  readonly importOf: (
    files: Readonly<Files>,
    extra?: ImportExtra,
  ) => Promise<ImportResult & { readonly folder: string }>;
  /** Every file in the library, from its root. */
  readonly onDisk: () => readonly string[];
  readonly rows: () => readonly MediaFileRow[];
  /** Another item of a book in this library's root: a second book, or the other format. */
  readonly addItem: (other: Readonly<OtherItem>) => ItemRow;
  /** Removes an item and its files. */
  readonly remove: (item?: ItemRow) => Promise<void>;
}

export interface OtherItem {
  /** The first book again, in another format; else a new book with this title. */
  readonly title: string;
  readonly module?: "audiobooks" | "ebooks";
  readonly series?: { readonly name: string; readonly position: string | null };
  readonly firstPublished?: number | null;
}

/** Removal without a download client to clean up. */
// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
export function removal({ db, library }: Readonly<Pick<Setup, "db" | "library">>): RemoveItemDeps {
  return {
    db,
    library,
    downloadsService: {
      deleteForItem: async () => {
        await Promise.resolve();
      },
    },
  };
}

export interface Options {
  readonly module?: "audiobooks" | "ebooks";
  readonly series?: { readonly name: string; readonly position: string | null };
  readonly cover?: Uint8Array;
  readonly publish?: PublishEvent;
  /** Runs while the source's cover is fetched. */
  readonly onCover?: () => void;
  readonly fs?: ImportFs;
}

// eslint-disable-next-line typescript/prefer-readonly-parameter-types -- holds the database handle
export async function setup(options: Readonly<Options> = {}): Promise<Setup> {
  // Nothing here waits yet; the tests read better when every setup is awaited.
  await Promise.resolve();
  const { module = "ebooks", series, cover, publish, onCover, fs } = options;
  const database = createTestDatabase("cevarr-book-import-");
  databases.push(database);
  const { db, directory } = database;
  runMigrations(db, loadCoreMigrations());
  const libraryFolder = path.join(directory, "library");
  mkdirSync(libraryFolder);
  const library = createLibraryRepository(db);
  const root = library.addRootFolder(module, libraryFolder);
  const books = createBooksRepository(db);
  const author = books.addAuthor({
    provider: "openlibrary",
    providerId: "OL1A",
    name: AUTHOR,
    sortName: "Ali, Sabahattin",
    aliases: [],
    otherIds: [],
    follow: "none",
  });
  const book = books.addBook({
    authorId: author.id,
    provider: "openlibrary",
    providerId: "OL24327596W",
    otherIds: [],
    title: TITLE,
    subtitle: "",
    titles: [],
    authorCredit: AUTHOR,
    authors: [],
    language: "tr",
    originalLanguage: "tr",
    firstPublished: 1943,
    seriesName: series?.name ?? null,
    seriesPosition: series?.position ?? null,
    overview: 'A "novel" about <Raif> & Maria.',
    coverId: cover === undefined ? null : 7,
  });
  const format = module === "ebooks" ? "ebook" : "audiobook";
  const item = library.upsertItem({
    module,
    type: libraryFor(module).itemType,
    title: TITLE,
    sortTitle: TITLE,
    year: 1943,
    overview: "",
    posterPath: "",
    provider: BOOK_PROVIDER,
    providerId: bookProviderId(book.id, format),
    monitor: true,
    rootFolderId: root.id,
    folderPath: "",
  });
  books.addFormat({ itemId: item.id, bookId: book.id, format });
  const downloads = createDownloadRepository(db);
  const client = downloads.createDownloadClient({
    name: "client",
    type: "qbittorrent",
    baseUrl: "http://localhost",
    username: "",
    password: "",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  const settings = createSettingsService(db, [
    { key: "imports.mode", default: "hardlink" },
    // Written for videos; books must not follow it.
    { key: "imports.template", default: "{{title}}.{{ext}}" },
  ]);
  const coverFile = path.join(directory, "source.jpg");
  if (cover !== undefined) {
    writeFileSync(coverFile, cover);
  }
  const pipeline: ImportPipeline = createImportPipeline({
    db,
    downloads,
    library,
    settings,
    ...(publish === undefined ? {} : { publish }),
    ...(fs === undefined ? {} : { fs }),
    books: createBookImporter({
      db,
      books,
      covers: {
        coverFor: async () => {
          await Promise.resolve();
          onCover?.();
          return cover === undefined ? null : coverFile;
        },
      },
    }),
  });
  let count = 0;

  /** A download with these files, ready to be imported. */
  function download(
    files: Readonly<Files>,
    { item: wanted = item, releaseTitle }: ImportExtra = {},
  ): { readonly id: number; readonly folder: string } {
    count += 1;
    const folder = path.join(directory, `download-${String(count)}`);
    for (const [name, data] of Object.entries(files)) {
      const file = path.join(folder, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    const { id } = downloads.createDownload({
      itemId: wanted.id,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: releaseTitle ?? `${AUTHOR} - ${wanted.title} [${String(count)}]`,
      clientId: String(count),
      category: wanted.module,
      status: "completed",
      size: 1,
      savePath: folder,
    });
    return { id, folder };
  }

  async function importOf(
    files: Readonly<Files>,
    { item: wanted, releaseTitle, ...extra }: ImportExtra = {},
  ): Promise<ImportResult & { readonly folder: string }> {
    const { id, folder } = download(files, {
      ...(wanted === undefined ? {} : { item: wanted }),
      ...(releaseTitle === undefined ? {} : { releaseTitle }),
    });
    const result = await pipeline.importDownload(id, { sourcePath: folder, ...extra });
    return { ...result, folder };
  }

  /** Every file in the library, from its root. */
  function onDisk(): readonly string[] {
    return readdirSync(libraryFolder, { recursive: true, encoding: "utf8" })
      .filter((name) => statSync(path.join(libraryFolder, name)).isFile())
      .toSorted();
  }

  let extras = 0;

  function addItem(other: Readonly<OtherItem>): ItemRow {
    const { title, series: of, firstPublished = 1965 } = other;
    const kind = other.module ?? module;
    extras += 1;
    const found =
      title === TITLE
        ? book
        : books.addBook({
            authorId: author.id,
            provider: "openlibrary",
            providerId: `OL${String(extras)}W`,
            otherIds: [],
            title,
            subtitle: "",
            titles: [],
            authorCredit: AUTHOR,
            authors: [],
            language: "tr",
            originalLanguage: "tr",
            firstPublished,
            seriesName: of?.name ?? null,
            seriesPosition: of?.position ?? null,
            overview: "",
            coverId: null,
          });
    const added = library.upsertItem({
      module: kind,
      type: libraryFor(kind).itemType,
      title,
      sortTitle: title,
      year: firstPublished,
      overview: "",
      posterPath: "",
      provider: BOOK_PROVIDER,
      providerId: bookProviderId(found.id, kind === "ebooks" ? "ebook" : "audiobook"),
      monitor: true,
      // The same folder, written another way: a root folder can belong to one library only.
      rootFolderId: kind === module ? root.id : library.addRootFolder(kind, `${libraryFolder}/`).id,
      folderPath: "",
    });
    books.addFormat({
      itemId: added.id,
      bookId: found.id,
      format: kind === "ebooks" ? "ebook" : "audiobook",
    });
    return added;
  }

  async function remove(removed: ItemRow = item): Promise<void> {
    const kind = removed.module === "ebooks" ? "ebooks" : "audiobooks";
    const deps = removal({ db, library });
    await removeItem(deps, { module: kind, itemId: removed.id, deleteFiles: true });
  }

  return {
    addItem,
    remove,
    db,
    downloads,
    library,
    settings,
    item,
    pipeline,
    root: libraryFolder,
    download,
    importOf,
    onDisk,
    rows: () => createMediaFilesRepository(db).findMediaFilesByItem(item.id),
  };
}

export const FOLDER = `${AUTHOR}/${TITLE}`;
