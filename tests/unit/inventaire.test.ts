import { describe, expect, test } from "bun:test";
import { createInventaireClient } from "../../src/core/metadata/inventaire";
import type { WorkQuery } from "../../src/core/metadata/inventaire";

const AUTHOR = {
  uri: "wd:Q982838",
  type: "human",
  labels: { tr: "Sabahattin Ali" },
  claims: { "wdt:P648": ["OL97057A"] },
};

const WORK = {
  uri: "wd:Q1",
  type: "work",
  labels: { en: "Memed, My Hawk" },
  claims: {
    "wdt:P50": ["wd:Q982838"],
    "wdt:P407": ["wd:Q256"],
    "wdt:P179": ["wd:Q2"],
    "wdt:P1545": ["1"],
    "wdt:P1476": ["İnce Memed"],
  },
};

const ENTITIES: Readonly<Record<string, object>> = {
  "wd:Q982838": AUTHOR,
  "wd:Q1": WORK,
  "wd:Q256": { uri: "wd:Q256", claims: { "wdt:P218": ["tr"] } },
  "wd:Q2": { uri: "wd:Q2", labels: { tr: "İnce Memed serisi" } },
  "wd:Q3": { ...WORK, uri: "wd:Q3" },
};

const QUERY: WorkQuery = {
  openLibraryIds: ["OL63283W"],
  title: "İnce Memed",
  authorIds: ["OL97057A"],
  authorNames: ["Sabahattin Ali"],
};

interface Found {
  readonly byId?: readonly string[];
  readonly byTitle?: readonly string[];
}

function client(found: Found): ReturnType<typeof createInventaireClient> {
  return createInventaireClient({
    userAgent: () => "Cevarr/0.0.0",
    queue: { run: async (task) => task() },
    sleep: async () => {
      // No waiting in a test.
    },
    fetch: (async (address: string) => {
      const url = new URL(address);
      if (url.pathname === "/api/entities/reverse-claims") {
        return Response.json({ uris: found.byId ?? [] });
      }
      if (url.pathname === "/api/search") {
        return Response.json({ results: (found.byTitle ?? []).map((uri) => ({ uri })) });
      }
      const uris = url.searchParams.get("uris")?.split("|") ?? [];
      return Response.json({
        entities: Object.fromEntries(uris.map((uri) => [uri, ENTITIES[uri]])),
      });
    }) as typeof globalThis.fetch,
  });
}

const FACTS = { originalLanguage: "tr", seriesName: "İnce Memed serisi", seriesPosition: "1" };
const NOTHING = { originalLanguage: null, seriesName: null, seriesPosition: null };

describe("Inventaire client", () => {
  test("finds a work by its Open Library id", async () => {
    expect(await client({ byId: ["wd:Q1"] }).workFacts(QUERY)).toEqual(FACTS);
  });

  test("finds a work by title and author when the id is unknown", async () => {
    expect(await client({ byTitle: ["wd:Q1"] }).workFacts(QUERY)).toEqual(FACTS);
  });

  test("guesses nothing", async () => {
    const stranger = { ...QUERY, authorIds: ["OL1A"], authorNames: ["Someone Else"] };
    const otherTitle = { ...QUERY, title: "Another book" };

    expect(await client({ byId: ["wd:Q1"] }).workFacts(stranger)).toEqual(NOTHING);
    expect(await client({ byTitle: ["wd:Q1", "wd:Q3"] }).workFacts(QUERY)).toEqual(NOTHING);
    expect(await client({ byTitle: ["wd:Q1"] }).workFacts(otherTitle)).toEqual(NOTHING);
    expect(await client({}).workFacts(QUERY)).toEqual(NOTHING);
  });

  test("knows nothing when the service fails", async () => {
    const failing = createInventaireClient({
      userAgent: () => "Cevarr/0.0.0",
      queue: { run: async (task) => task() },
      sleep: async () => {
        // No waiting in a test.
      },
      fetch: (async () => new Response("", { status: 500 })) as unknown as typeof globalThis.fetch,
    });

    expect(await failing.workFacts(QUERY)).toEqual(NOTHING);
  });
});
