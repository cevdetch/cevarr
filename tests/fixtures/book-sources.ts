/* eslint-disable typescript/require-await, require-await -- the stubbed sources answer at once */
import type { BookSources } from "../../src/core/books/client";
import type { WorkEdition, WorkHit } from "../../src/core/metadata/open-library";

export const AUTHOR = { id: "OL1A", name: "Andy <Weir>" };
export const TITLE = "Project Hail Mary";

export function hit(id: string, title: string): WorkHit {
  return {
    id,
    title,
    subtitle: "",
    authors: [AUTHOR],
    authorAliases: [],
    firstPublished: 2021,
    editionCount: 3,
    languages: ["en", "de"],
    coverId: null,
  };
}

function edition(title: string, language: string): WorkEdition {
  return {
    id: `${language}-${title}`,
    title,
    subtitle: "",
    languages: [language],
    isbns: [],
    publishDate: null,
    coverId: null,
  };
}

export interface StubOptions {
  readonly original?: string | null;
  readonly works?: readonly WorkHit[];
  /** Editions besides the English and German ones, as [title, language]. */
  readonly editions?: readonly (readonly [string, string])[];
  readonly description?: string;
  /** Whether reading an author's list fails, asked each time. */
  readonly listFails?: () => boolean;
}

export function bookSources({
  original = "en",
  works = [hit("OL1W", TITLE), hit("OL2W", "Artemis")],
  editions = [],
  description = "A <novel>.",
  listFails = (): boolean => false,
}: StubOptions = {}): BookSources {
  const find = (id: string): WorkHit | null => works.find((work) => work.id === id) ?? null;
  return {
    openLibrary: {
      searchBooks: async () => [...works],
      searchAuthors: async () => [],
      getWork: async (id) => ({
        id,
        title: find(id)?.title ?? "",
        subtitle: "",
        description,
        authorIds: [AUTHOR.id],
        coverId: null,
      }),
      findWork: async (id) => find(id),
      listEditions: async (id) => [
        edition(find(id)?.title ?? "", "en"),
        edition("Der Astronaut", "de"),
        ...editions.map(([title, language]) => edition(title, language)),
      ],
      listAuthorWorks: async () => {
        if (listFails()) {
          throw new Error("no answer");
        }
        return { works: [...works], total: works.length };
      },
    },
    inventaire: {
      workFacts: async () => ({
        originalLanguage: original,
        seriesName: null,
        seriesPosition: null,
      }),
    },
  };
}
