/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
import { BOOK_SOURCE } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AuthorRow, BookFormat } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BooksRepository, CatalogueRow, Follow } from "../../core/books/repository";
import type { BookSources } from "../../core/books/client";
import { mergeWorks, titleKey } from "../../core/books/merge";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MergedWork } from "../../core/books/merge";
import { languageMeets } from "../../core/languages";
import type { WorkHit } from "../../core/metadata/open-library";
import type { BooksDeps } from "../../core/modules";
import type { AddBookInput, AddResult } from "./service";
import { defaultLanguage, ORIGINAL_LANGUAGE } from "./settings";

export interface AddAuthorInput {
  readonly providerId: string;
  /** The source's other records of the same person. */
  readonly otherIds?: readonly string[];
  readonly follow: Follow;
}

export type AuthorResult =
  | { readonly ok: true; readonly authorId: number }
  | { readonly ok: false; readonly reason: string };

export interface Authors {
  readonly addAuthor: (input: AddAuthorInput) => Promise<AuthorResult>;
  readonly refreshAuthor: (authorId: number, urgent: boolean) => Promise<void>;
}

interface FollowDeps {
  readonly context: BooksDeps;
  readonly books: BooksRepository;
  readonly sources: () => BookSources;
  readonly addBook: (input: AddBookInput) => Promise<AddResult>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Years are all that is known, so a work counts as new from the year this long before. */
const RECENT_DAYS = 90;

/** "Last, First", for lists. */
export function sortNameOf(name: string): string {
  const words = name.trim().split(" ");
  const last = words.pop() ?? "";
  return words.length === 0 ? last : `${last}, ${words.join(" ")}`;
}

async function readWorks(
  { sources }: FollowDeps,
  ids: readonly string[],
  urgent: boolean,
): Promise<readonly WorkHit[]> {
  const read = await Promise.all(
    ids.map(async (id) => {
      const { works } = await sources().openLibrary.listAuthorWorks(id, { urgent });
      return works;
    }),
  );
  return read.flat();
}

function catalogueOf(
  works: readonly WorkHit[],
  author: Pick<AuthorRow, "name" | "aliases">,
): readonly MergedWork[] {
  return mergeWorks(works, {
    authorNames: [author.name, ...author.aliases],
    birthYear: null,
    currentYear: new Date().getFullYear(),
  });
}

/** The formats a followed author's books are had in; both when there is none yet. */
function followedFormats({ books }: FollowDeps, authorId: number): readonly BookFormat[] {
  const had = new Set(
    books
      .listBooks()
      .filter((book) => book.authorId === authorId)
      .flatMap((book) => books.listFormats(book.id).map(({ format }) => format)),
  );
  return had.size === 0 ? ["ebook", "audiobook"] : [...had];
}

/** The catalogue entries that are later books of the author and not in the library. */
function laterWorks(
  { books }: FollowDeps,
  author: AuthorRow,
  { unknown, readAt }: { readonly unknown: ReadonlySet<string>; readonly readAt: string },
): readonly CatalogueRow[] {
  const since = new Date(new Date(readAt).getTime() - RECENT_DAYS * DAY_MS).getUTCFullYear();
  const added = new Set(
    books
      .listBooks()
      .filter((book) => book.authorId === author.id)
      .map((book) => titleKey(book.title)),
  );
  return books
    .listCatalogue(author.id)
    .filter((row) => unknown.has(row.providerId) && row.kind === "work" && row.bookId === null)
    .filter((row) => (row.firstPublished ?? 0) >= since && !added.has(titleKey(row.title)));
}

/** Wants one new work; false when it could not be read and is to be tried again. */
async function wantWork(deps: FollowDeps, authorId: number, row: CatalogueRow): Promise<boolean> {
  const { logger, settings } = deps.context;
  const fixed = defaultLanguage(settings);
  const language = row.languages.some((entry) => languageMeets(entry, fixed))
    ? fixed
    : ORIGINAL_LANGUAGE;
  try {
    const result = await deps.addBook({
      providerId: row.providerId,
      language,
      formats: followedFormats(deps, authorId).map((format) => ({ format })),
      search: true,
    });
    if (!result.ok) {
      logger.info("new book not added", { title: row.title, reason: result.reason });
    }
    return true;
  } catch (error) {
    logger.error("new book not added", {
      title: row.title,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function refresh(deps: FollowDeps, authorId: number, urgent: boolean): Promise<void> {
  const { books } = deps;
  const before = books.findAuthor(authorId);
  if (before === null || before.provider !== BOOK_SOURCE) {
    return;
  }
  const works = await readWorks(deps, [before.providerId, ...before.otherIds], urgent);
  // The settings may have changed, or the author gone, while the source answered.
  const author = books.findAuthor(authorId);
  if (author === null) {
    return;
  }
  const catalogue = catalogueOf(works, author);
  const unknown = new Set(books.saveCatalogue(authorId, catalogue));
  // The first read says what there is, not what is new.
  if (author.follow !== "new" || before.refreshedAt === null) {
    return;
  }
  const failed = new Set<string>();
  for (const row of laterWorks(deps, author, { unknown, readAt: before.refreshedAt })) {
    // eslint-disable-next-line no-await-in-loop -- the sources take one request at a time
    if (!(await wantWork(deps, authorId, row))) {
      failed.add(row.providerId);
    }
  }
  if (failed.size > 0) {
    // Left out of the catalogue, they are new again the next time.
    books.saveCatalogue(
      authorId,
      catalogue.filter((work) => !failed.has(work.id)),
    );
  }
}

async function add(deps: FollowDeps, input: AddAuthorInput): Promise<AuthorResult> {
  const { books } = deps;
  const known = books.findAuthorByProvider(BOOK_SOURCE, input.providerId);
  if (known !== null) {
    books.updateAuthor(known.id, { follow: input.follow });
    if (known.refreshedAt === null) {
      await refresh(deps, known.id, true);
    }
    return { ok: true, authorId: known.id };
  }
  const otherIds = input.otherIds ?? [];
  const ids = new Set([input.providerId, ...otherIds]);
  const works = await readWorks(deps, [...ids], true);
  const hit = works.find((work) => work.authors.some(({ id }) => ids.has(id)));
  const name = hit?.authors.find(({ id }) => ids.has(id))?.name;
  if (hit === undefined || name === undefined) {
    return { ok: false, reason: "Open Library lists no works of this author." };
  }
  // Other spellings are told apart by author only when there is one.
  const aliases = hit.authors.length === 1 ? hit.authorAliases : [];
  const author = books.addAuthor({
    provider: BOOK_SOURCE,
    providerId: input.providerId,
    name,
    sortName: sortNameOf(name),
    aliases,
    otherIds,
    follow: input.follow,
  });
  books.saveCatalogue(author.id, catalogueOf(works, author));
  return { ok: true, authorId: author.id };
}

export function createAuthors(deps: FollowDeps): Authors {
  return {
    addAuthor: async (input): Promise<AuthorResult> => {
      const result = await add(deps, input);
      return result;
    },
    refreshAuthor: async (authorId, urgent): Promise<void> => {
      await refresh(deps, authorId, urgent);
    },
  };
}
