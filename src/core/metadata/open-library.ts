import { toLanguageCode } from "../languages";
import { createJsonSource, isObject, optionalList, strings, text } from "./json-source";
import type { JsonSourceOptions, Payload } from "./json-source";
import type { RunOptions } from "./request-queue";

const BASE_URL = "https://openlibrary.org";
const COVERS_URL = "https://covers.openlibrary.org/b/id";
const MAX_RETRIES = 4;
const PAGE_SIZE = 100;
const SEARCH_LIMIT = 25;
const AUTHOR_LIMIT = 10;
/** Prolific authors have thousands of records, mostly copies. */
const DEFAULT_WORKS_LIMIT = 1000;
const DEFAULT_EDITIONS_LIMIT = 500;
const WORK_FIELDS =
  "key,title,subtitle,author_key,author_name,author_alternative_name,first_publish_year,edition_count,language,cover_i";

export class OpenLibraryError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = "OpenLibraryError";
    this.status = status;
  }
}

/** A work as the search lists it. */
export interface WorkHit {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly authors: readonly { readonly id: string; readonly name: string }[];
  /** Other spellings of the authors' names, not told apart by author. */
  readonly authorAliases: readonly string[];
  readonly firstPublished: number | null;
  readonly editionCount: number;
  /** ISO 639-1, of all editions. */
  readonly languages: readonly string[];
  readonly coverId: number | null;
}

export interface AuthorHit {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly birthDate: string | null;
  readonly workCount: number;
  readonly topWork: string | null;
}

export interface Work {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly authorIds: readonly string[];
  readonly coverId: number | null;
}

export interface WorkEdition {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly languages: readonly string[];
  readonly isbns: readonly string[];
  readonly publishDate: string | null;
  readonly coverId: number | null;
}

export interface AuthorWorks {
  readonly works: readonly WorkHit[];
  /** How many there are, which can be more than were read. */
  readonly total: number;
}

export interface LimitedOptions extends RunOptions {
  readonly limit?: number;
}

export interface OpenLibraryClient {
  readonly searchBooks: (
    query: { readonly title?: string; readonly author?: string },
    options?: RunOptions,
  ) => Promise<WorkHit[]>;
  readonly searchAuthors: (name: string, options?: RunOptions) => Promise<AuthorHit[]>;
  readonly getWork: (id: string, options?: RunOptions) => Promise<Work>;
  /** The work as a search lists it, with its authors' names and first year. */
  readonly findWork: (id: string, options?: RunOptions) => Promise<WorkHit | null>;
  readonly listEditions: (workId: string, options?: LimitedOptions) => Promise<WorkEdition[]>;
  /** The works with the most editions first. */
  readonly listAuthorWorks: (authorId: string, options?: LimitedOptions) => Promise<AuthorWorks>;
}

export type CoverSize = "S" | "M" | "L";

export function coverUrl(coverId: number, size: CoverSize = "L"): string {
  return `${COVERS_URL}/${coverId}-${size}.jpg`;
}

function unreadable(): OpenLibraryError {
  return new OpenLibraryError(502, "Open Library sent an answer that could not be read.");
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw unreadable();
  }
  return value;
}

function asObject(value: unknown): Payload {
  if (!isObject(value)) {
    throw unreadable();
  }
  return value;
}

/** "/works/OL1W" and "OL1W" both give "OL1W". */
function id(value: unknown): string {
  const last = text(value).split("/").at(-1) ?? "";
  if (last === "") {
    throw unreadable();
  }
  return last;
}

/** Open Library marks a removed cover with -1. */
function readCover(value: unknown): number | null {
  return typeof value === "number" && value > 0 ? value : null;
}

function firstCover(value: unknown): number | null {
  return (
    optionalList(value)
      .map((entry) => readCover(entry))
      .find((cover) => cover !== null) ?? null
  );
}

/** MARC codes; "mul", "und" and other stand-ins are left out. */
function languages(codes: readonly string[]): string[] {
  return [...new Set(codes.flatMap((code) => toLanguageCode(code) ?? []))];
}

function readWorkHit(value: unknown): WorkHit {
  const item = asObject(value);
  const names = strings(item.author_name);
  return {
    id: id(item.key),
    title: text(item.title),
    subtitle: text(item.subtitle),
    authors: strings(item.author_key).map((key, index) => ({ id: key, name: names[index] ?? "" })),
    authorAliases: strings(item.author_alternative_name),
    firstPublished: typeof item.first_publish_year === "number" ? item.first_publish_year : null,
    editionCount: typeof item.edition_count === "number" ? item.edition_count : 0,
    languages: languages(strings(item.language)),
    coverId: readCover(item.cover_i),
  };
}

function readAuthorHit(value: unknown): AuthorHit {
  const item = asObject(value);
  return {
    id: id(item.key),
    name: text(item.name),
    aliases: strings(item.alternate_names),
    birthDate: text(item.birth_date) || null,
    workCount: typeof item.work_count === "number" ? item.work_count : 0,
    topWork: text(item.top_work) || null,
  };
}

function readWork(value: Payload): Work {
  // A description is a string, or a typed value around one.
  const { description } = value;
  return {
    id: id(value.key),
    title: text(value.title),
    subtitle: text(value.subtitle),
    description: isObject(description) ? text(description.value) : text(description),
    authorIds: optionalList(value.authors).flatMap((entry) =>
      isObject(entry) && isObject(entry.author) ? [id(entry.author.key)] : [],
    ),
    coverId: firstCover(value.covers),
  };
}

function readEdition(value: unknown): WorkEdition {
  const item = asObject(value);
  const codes = optionalList(item.languages).flatMap((entry) =>
    isObject(entry) ? [text(entry.key).split("/").at(-1) ?? ""] : [],
  );
  return {
    id: id(item.key),
    title: text(item.title),
    subtitle: text(item.subtitle),
    languages: languages(codes),
    isbns: [...strings(item.isbn_13), ...strings(item.isbn_10)],
    publishDate: text(item.publish_date) || null,
    coverId: firstCover(item.covers),
  };
}

export function createOpenLibraryClient(options: JsonSourceOptions): OpenLibraryClient {
  const get = createJsonSource({
    ...options,
    name: "Open Library",
    defaultBaseUrl: BASE_URL,
    retries: MAX_RETRIES,
    fail: (status, message) => new OpenLibraryError(status, message),
  });

  async function search(
    parameters: Readonly<Record<string, string>>,
    runOptions: RunOptions | undefined,
  ): Promise<{ readonly works: WorkHit[]; readonly total: number }> {
    const query = new URLSearchParams({ ...parameters, fields: WORK_FIELDS });
    const payload = await get(`/search.json?${query.toString()}`, runOptions);
    const works = list(payload.docs).map((doc) => readWorkHit(doc));
    return { works, total: typeof payload.numFound === "number" ? payload.numFound : works.length };
  }

  return {
    searchBooks: async (query, runOptions): Promise<WorkHit[]> => {
      const parameters: Record<string, string> = {};
      for (const [key, value] of Object.entries(query)) {
        if (value.trim() !== "") {
          parameters[key] = value.trim();
        }
      }
      if (Object.keys(parameters).length === 0) {
        return [];
      }
      const found = await search({ ...parameters, limit: String(SEARCH_LIMIT) }, runOptions);
      return found.works;
    },

    searchAuthors: async (name, runOptions): Promise<AuthorHit[]> => {
      if (name.trim() === "") {
        return [];
      }
      const query = new URLSearchParams({ q: name.trim(), limit: String(AUTHOR_LIMIT) });
      const payload = await get(`/search/authors.json?${query.toString()}`, runOptions);
      return list(payload.docs).map((doc) => readAuthorHit(doc));
    },

    getWork: async (workId, runOptions): Promise<Work> => {
      const payload = await get(`/works/${encodeURIComponent(workId)}.json`, runOptions);
      return readWork(payload);
    },

    findWork: async (workId, runOptions): Promise<WorkHit | null> => {
      const found = await search({ q: `key:"/works/${workId}"`, limit: "1" }, runOptions);
      return found.works.find((work) => work.id === workId) ?? null;
    },

    listEditions: async (workId, runOptions): Promise<WorkEdition[]> => {
      const limit = runOptions?.limit ?? DEFAULT_EDITIONS_LIMIT;
      const all: WorkEdition[] = [];
      while (all.length < limit) {
        const size = Math.min(PAGE_SIZE, limit - all.length);
        // eslint-disable-next-line no-await-in-loop -- each page starts where the last ended
        const payload = await get(
          `/works/${encodeURIComponent(workId)}/editions.json?limit=${size}&offset=${all.length}`,
          runOptions,
        );
        const page = list(payload.entries);
        all.push(...page.map((entry) => readEdition(entry)));
        if (page.length === 0 || all.length >= Number(payload.size)) {
          break;
        }
      }
      return all;
    },

    listAuthorWorks: async (authorId, runOptions): Promise<AuthorWorks> => {
      const limit = runOptions?.limit ?? DEFAULT_WORKS_LIMIT;
      const works: WorkHit[] = [];
      let total = 0;
      while (works.length < limit) {
        // eslint-disable-next-line no-await-in-loop -- each page starts where the last ended
        const page = await search(
          {
            q: `author_key:${authorId}`,
            sort: "editions",
            limit: String(Math.min(PAGE_SIZE, limit - works.length)),
            offset: String(works.length),
          },
          runOptions,
        );
        works.push(...page.works);
        ({ total } = page);
        if (page.works.length === 0 || works.length >= total) {
          break;
        }
      }
      return { works, total };
    },
  };
}
