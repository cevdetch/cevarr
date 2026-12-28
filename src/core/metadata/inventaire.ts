import { titleKey } from "../books/merge";
import { toLanguageCode } from "../languages";
import { createJsonSource, isObject, optionalList, strings, text } from "./json-source";
import type { JsonSourceOptions, Payload } from "./json-source";
import type { RunOptions } from "./request-queue";

const BASE_URL = "https://inventaire.io";
const MAX_RETRIES = 1;
const CANDIDATES = 5;
/** Duplicate records of a work, each of which costs a request. */
const MAX_IDS = 3;

class InventaireError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = "InventaireError";
    this.status = status;
  }
}

export interface WorkQuery {
  /** The Open Library work, the main record first. */
  readonly openLibraryIds: readonly string[];
  readonly title: string;
  readonly authorIds: readonly string[];
  readonly authorNames: readonly string[];
}

/** What Open Library does not tell; null when not known for sure. */
export interface WorkFacts {
  readonly originalLanguage: string | null;
  readonly seriesName: string | null;
  readonly seriesPosition: string | null;
}

export interface InventaireClient {
  /** Never fails: without an answer nothing is known. */
  readonly workFacts: (query: WorkQuery, options?: RunOptions) => Promise<WorkFacts>;
}

const UNKNOWN: WorkFacts = { originalLanguage: null, seriesName: null, seriesPosition: null };

interface Entity {
  readonly uri: string;
  readonly type: string;
  readonly labels: Payload;
  readonly aliases: Payload;
  readonly claims: Payload;
}

function readEntity(value: unknown): Entity | null {
  if (!isObject(value)) {
    return null;
  }
  return {
    uri: text(value.uri),
    type: text(value.type),
    labels: isObject(value.labels) ? value.labels : {},
    aliases: isObject(value.aliases) ? value.aliases : {},
    claims: isObject(value.claims) ? value.claims : {},
  };
}

function claims(entity: Entity, property: string): string[] {
  return strings(entity.claims[property]);
}

/** The only value of a property; none when there are several to choose from. */
function claim(entity: Entity, property: string): string | null {
  const values = claims(entity, property);
  return values.length === 1 ? (values[0] ?? null) : null;
}

function names(entity: Entity): string[] {
  return [
    ...strings(Object.values(entity.labels)),
    ...Object.values(entity.aliases).flatMap((value) => strings(value)),
  ];
}

export function createInventaireClient(options: JsonSourceOptions): InventaireClient {
  const get = createJsonSource({
    ...options,
    name: "Inventaire",
    defaultBaseUrl: BASE_URL,
    retries: MAX_RETRIES,
    fail: (status, message) => new InventaireError(status, message),
  });

  async function entities(
    uris: readonly string[],
    runOptions: RunOptions | undefined,
  ): Promise<Entity[]> {
    if (uris.length === 0) {
      return [];
    }
    const query = encodeURIComponent([...new Set(uris)].join("|"));
    const payload = await get(`/api/entities/by-uris?uris=${query}`, runOptions);
    const found = isObject(payload.entities) ? Object.values(payload.entities) : [];
    const read: Entity[] = [];
    for (const value of found) {
      const entity = readEntity(value);
      if (entity !== null) {
        read.push(entity);
      }
    }
    return read;
  }

  /** The one work among these that is by one of the authors. */
  async function theOne(
    works: readonly Entity[],
    query: WorkQuery,
    runOptions: RunOptions | undefined,
  ): Promise<Entity | null> {
    const authors = await entities(
      works.flatMap((work) => claims(work, "wdt:P50")),
      runOptions,
    );
    const wanted = new Set(query.authorNames.map((name) => titleKey(name)));
    const matching = new Set(
      authors
        .filter(
          (author) =>
            claims(author, "wdt:P648").some((key) => query.authorIds.includes(key)) ||
            names(author).some((name) => wanted.has(titleKey(name))),
        )
        .map((author) => author.uri),
    );
    const [first, second] = works.filter((work) =>
      claims(work, "wdt:P50").some((uri) => matching.has(uri)),
    );
    return second === undefined ? (first ?? null) : null;
  }

  async function byOpenLibraryId(
    query: WorkQuery,
    runOptions: RunOptions | undefined,
  ): Promise<Entity | null> {
    for (const key of query.openLibraryIds.slice(0, MAX_IDS)) {
      const parameters = new URLSearchParams({ property: "wdt:P648", value: key });
      // eslint-disable-next-line no-await-in-loop -- the next id only when this one is unknown
      const payload = await get(
        `/api/entities/reverse-claims?${parameters.toString()}`,
        runOptions,
      );
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const found = await entities(strings(payload.uris), runOptions);
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const work = await theOne(
        found.filter((entity) => entity.type === "work"),
        query,
        runOptions,
      );
      if (work !== null) {
        return work;
      }
    }
    return null;
  }

  async function byTitle(
    query: WorkQuery,
    runOptions: RunOptions | undefined,
  ): Promise<Entity | null> {
    const parameters = new URLSearchParams({
      types: "work",
      search: query.title,
      lang: "en",
      limit: String(CANDIDATES),
    });
    const payload = await get(`/api/search?${parameters.toString()}`, runOptions);
    const uris = optionalList(payload.results).flatMap((result) =>
      isObject(result) ? [text(result.uri)] : [],
    );
    const wanted = titleKey(query.title);
    const found = await entities(uris.slice(0, CANDIDATES), runOptions);
    const titled = found.filter((work) =>
      [...names(work), ...claims(work, "wdt:P1476")].some((name) => titleKey(name) === wanted),
    );
    return theOne(titled, query, runOptions);
  }

  async function facts(work: Entity, runOptions: RunOptions | undefined): Promise<WorkFacts> {
    const language = claim(work, "wdt:P407");
    const series = claim(work, "wdt:P179");
    const linked = await entities(
      [language, series].filter((uri) => uri !== null),
      runOptions,
    );
    const languageEntity = linked.find((entity) => entity.uri === language);
    const code = languageEntity === undefined ? null : claim(languageEntity, "wdt:P218");
    const labels = linked.find((entity) => entity.uri === series)?.labels ?? {};
    const seriesName = text(labels.en ?? labels.mul ?? Object.values(labels)[0]) || null;
    return {
      originalLanguage: code === null ? null : toLanguageCode(code),
      seriesName,
      seriesPosition: seriesName === null ? null : claim(work, "wdt:P1545"),
    };
  }

  return {
    workFacts: async (query, runOptions): Promise<WorkFacts> => {
      try {
        const work =
          (await byOpenLibraryId(query, runOptions)) ?? (await byTitle(query, runOptions));
        return work === null ? UNKNOWN : await facts(work, runOptions);
      } catch (error) {
        if (error instanceof InventaireError) {
          return UNKNOWN;
        }
        throw error;
      }
    },
  };
}
