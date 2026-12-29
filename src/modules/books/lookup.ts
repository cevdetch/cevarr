import { BOOK_SOURCE } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFormat, BooksRepository } from "../../core/books/repository";
import type { BookSources } from "../../core/books/client";
import { editionTitles, mergeAuthors, mergeWorks, titleKey } from "../../core/books/merge";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookTitle, MergedAuthor, MergedWork, WorkKind } from "../../core/books/merge";
import type { WorkHit } from "../../core/metadata/open-library";

const URGENT = { urgent: true };

export interface BookHit {
  readonly providerId: string;
  /** The source's other records of the same work. */
  readonly otherIds: readonly string[];
  readonly title: string;
  readonly subtitle: string;
  readonly authors: readonly { readonly id: string; readonly name: string }[];
  readonly year: number | null;
  readonly languages: readonly string[];
  readonly coverId: number | null;
  readonly kind: WorkKind;
}

export interface BookPreview {
  readonly providerId: string;
  readonly otherIds: readonly string[];
  /** As the source lists the work, in no particular language. */
  readonly title: string;
  readonly subtitle: string;
  readonly authors: readonly { readonly id: string; readonly name: string }[];
  readonly authorAliases: readonly string[];
  readonly year: number | null;
  readonly originalLanguage: string | null;
  /** The languages editions exist in, each with its most common title. */
  readonly languages: readonly BookTitle[];
  readonly titles: readonly BookTitle[];
  readonly series: { readonly name: string; readonly position: string | null } | null;
  readonly coverId: number | null;
  readonly description: string;
  /** The book, once it was added. */
  readonly bookId: number | null;
  readonly addedFormats: readonly BookFormat[];
}

export interface Lookup {
  readonly searchBooks: (query: string) => Promise<readonly BookHit[]>;
  /** The books of this title, by this author when one is given. */
  readonly findBooks: (wanted: { readonly title: string; readonly author?: string }) => Promise<readonly BookHit[]>;
  readonly searchAuthors: (query: string) => Promise<readonly MergedAuthor[]>;
  readonly previewBook: (providerId: string) => Promise<BookPreview>;
}

function merged(records: readonly WorkHit[]): readonly MergedWork[] {
  return mergeWorks(records, {
    authorNames: records.flatMap((record) => record.authors.map(({ name }) => name)),
    birthYear: null,
    currentYear: new Date().getFullYear(),
  });
}

/** One entry for each work of each first author, in the order the source found them. */
function mergeHits(hits: readonly WorkHit[]): readonly BookHit[] {
  const byId = new Map(hits.map((hit, index) => [hit.id, { hit, index }]));
  const groups = Map.groupBy(hits, (hit) => hit.authors[0]?.id ?? hit.id);
  return (
    [...groups.values()]
      .flatMap((group) => merged(group))
      .map((work) => {
        const places = [work.id, ...work.otherIds].map((id) => byId.get(id)?.index ?? hits.length);
        return { work, place: Math.min(...places) };
      })
      .toSorted((a, b) => a.place - b.place)
      .map(({ work }) => ({
        providerId: work.id,
        otherIds: work.otherIds,
        title: work.title,
        subtitle: work.subtitle,
        authors: byId.get(work.id)?.hit.authors ?? [],
        year: work.firstPublished,
        languages: work.languages,
        coverId: work.coverId,
        kind: work.kind,
      }))
      // Study aids and box sets follow the books themselves.
      .toSorted((a, b) => Number(a.kind !== "work") - Number(b.kind !== "work"))
  );
}

/** The words as a title and as an author's name; the hits of the two take turns. */
async function searchBoth({ openLibrary }: BookSources, words: string): Promise<readonly WorkHit[]> {
  const [titled, written] = await Promise.all([
    openLibrary.searchBooks({ title: words }, URGENT),
    openLibrary.searchBooks({ author: words }, URGENT),
  ]);
  // Words that are a title are hardly meant as a name.
  if (titled.some((hit) => titleKey(hit.title) === titleKey(words))) {
    return [...new Map([...titled, ...written].map((hit) => [hit.id, hit])).values()];
  }
  const turns = Array.from({ length: Math.max(titled.length, written.length) }, (_, index) => [
    ...titled.slice(index, index + 1),
    ...written.slice(index, index + 1),
  ]).flat();
  return [...new Map(turns.map((hit) => [hit.id, hit])).values()];
}

/** The most common title of each language. */
function firstOfEach(titles: readonly BookTitle[]): readonly BookTitle[] {
  return [...Map.groupBy(titles, ({ language }) => language).values()].flatMap((group) => group.slice(0, 1));
}

/** The work with the source's other records of it, as the search shows it. */
function sameWork(hit: WorkHit | null, namesakes: readonly WorkHit[]): MergedWork | null {
  if (hit === null) {
    return null;
  }
  const author = hit.authors[0]?.id;
  const others = namesakes.filter(
    (other) => other.id !== hit.id && author !== undefined && other.authors[0]?.id === author,
  );
  const works = merged([hit, ...others]);
  const found = works.find(({ id, otherIds }) => id === hit.id || otherIds.includes(hit.id));
  if (found === undefined) {
    return null;
  }
  const ids = [found.id, ...found.otherIds].filter((id) => id !== hit.id);
  return { ...found, id: hit.id, otherIds: ids };
}

/** What the source says of one work, and what of it is in the library. */
async function preview(
  { openLibrary, inventaire }: BookSources,
  books: BooksRepository,
  providerId: string,
): Promise<BookPreview> {
  const work = await openLibrary.getWork(providerId, URGENT);
  const [hit, editions, namesakes] = await Promise.all([
    openLibrary.findWork(work.id, URGENT),
    openLibrary.listEditions(work.id, URGENT),
    // The source often has a book several times; without the others only the year may be later.
    openLibrary.searchBooks({ title: work.title }, URGENT).catch((): readonly WorkHit[] => []),
  ]);
  const authors = hit?.authors ?? [];
  const book = books.findBookByProvider(BOOK_SOURCE, work.id);
  const same = sameWork(hit, namesakes);
  const known = [...(book?.otherIds ?? []), ...(same?.otherIds ?? [])];
  const facts = await inventaire.workFacts(
    {
      openLibraryIds: [work.id],
      title: work.title,
      authorIds: work.authorIds,
      authorNames: authors.map(({ name }) => name),
    },
    URGENT,
  );
  const titles = editionTitles(editions);
  return {
    providerId: work.id,
    otherIds: [...new Set(known)],
    title: work.title,
    subtitle: work.subtitle,
    authors,
    authorAliases: hit?.authorAliases ?? [],
    year: same?.firstPublished ?? null,
    originalLanguage: facts.originalLanguage,
    languages: firstOfEach(titles),
    titles,
    series: facts.seriesName === null ? null : { name: facts.seriesName, position: facts.seriesPosition },
    coverId: work.coverId,
    description: work.description,
    bookId: book?.id ?? null,
    addedFormats: book === null ? [] : books.listFormats(book.id).map(({ format }) => format),
  };
}

export function createLookup(sources: () => BookSources, books: BooksRepository): Lookup {
  return {
    searchBooks: async (query): Promise<readonly BookHit[]> => {
      const hits = await searchBoth(sources(), query);
      return mergeHits(hits);
    },
    findBooks: async (wanted): Promise<readonly BookHit[]> => {
      const hits = await sources().openLibrary.searchBooks(wanted);
      return mergeHits(hits);
    },
    searchAuthors: async (query): Promise<readonly MergedAuthor[]> => {
      const hits = await sources().openLibrary.searchAuthors(query, URGENT);
      return mergeAuthors(hits);
    },
    previewBook: async (providerId): Promise<BookPreview> => {
      const found = await preview(sources(), books, providerId);
      return found;
    },
  };
}
