import { describe, expect, test } from "bun:test";
import { bookSourceUserAgent } from "../../src/core/books/client";
import {
  coverUrl,
  createOpenLibraryClient,
  OpenLibraryError,
} from "../../src/core/metadata/open-library";
import type { OpenLibraryClient } from "../../src/core/metadata/open-library";
import type { RequestQueue } from "../../src/core/metadata/request-queue";

interface Setup {
  readonly client: OpenLibraryClient;
  readonly urls: string[];
  readonly agents: string[];
  readonly waits: number[];
}

function setup(replies: (Response | Error)[]): Setup {
  const urls: string[] = [];
  const agents: string[] = [];
  const waits: number[] = [];
  const queue: RequestQueue = { run: async (task) => task() };
  const client = createOpenLibraryClient({
    userAgent: () => "Cevarr/0.0.0",
    queue,
    baseUrl: "http://ol.test",
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetch: (async (url: string, init: RequestInit) => {
      urls.push(url);
      agents.push(new Headers(init.headers).get("user-agent") ?? "");
      const reply = replies.shift() ?? new Error("no reply left");
      if (reply instanceof Error) {
        throw reply;
      }
      return reply;
    }) as typeof globalThis.fetch,
  });
  return { client, urls, agents, waits };
}

const json = (body: unknown): Response => Response.json(body);

const hit = {
  key: "/works/OL24327596W",
  title: "Kürk Mantolu Madonna",
  author_key: ["OL97057A"],
  author_name: ["Sabahattin Ali"],
  author_alternative_name: ["Sabahattin ALI"],
  first_publish_year: 2019,
  edition_count: 25,
  language: ["eng", "tur", "mul"],
  cover_i: 10_848_013,
};

const entry = (id: string): unknown => ({
  key: `/books/${id}`,
  title: "Madonna in a Fur Coat",
  languages: [{ key: "/languages/eng" }],
  isbn_13: ["9780241293850"],
  publish_date: "2016",
});

describe("Open Library client", () => {
  test("searches by title and author", async () => {
    const { client, urls, agents } = setup([json({ numFound: 1, docs: [hit] })]);

    const found = await client.searchBooks({ title: " Kürk ", author: "Ali" });

    expect(found).toEqual([
      {
        id: "OL24327596W",
        title: "Kürk Mantolu Madonna",
        subtitle: "",
        authors: [{ id: "OL97057A", name: "Sabahattin Ali" }],
        authorAliases: ["Sabahattin ALI"],
        firstPublished: 2019,
        editionCount: 25,
        languages: ["en", "tr"],
        coverId: 10_848_013,
      },
    ]);
    const url = new URL(urls[0] ?? "");
    expect(url.pathname).toBe("/search.json");
    expect(url.searchParams.get("title")).toBe("Kürk");
    expect(url.searchParams.get("author")).toBe("Ali");
    expect(agents).toEqual(["Cevarr/0.0.0"]);
  });

  test("asks nothing for an empty search", async () => {
    const { client, urls } = setup([]);

    expect(await client.searchBooks({ title: " " })).toEqual([]);
    expect(await client.searchAuthors("")).toEqual([]);
    expect(urls).toEqual([]);
  });

  test("searches authors", async () => {
    const { client } = setup([
      json({
        docs: [
          {
            key: "OL97057A",
            name: "Sabahattin Ali",
            alternate_names: ["Ali Sabahattin"],
            birth_date: "1907",
            work_count: 209,
            top_work: "Kürk Mantolu Madonna",
          },
        ],
      }),
    ]);

    expect(await client.searchAuthors("Sabahattin Ali")).toEqual([
      {
        id: "OL97057A",
        name: "Sabahattin Ali",
        aliases: ["Ali Sabahattin"],
        birthDate: "1907",
        workCount: 209,
        topWork: "Kürk Mantolu Madonna",
      },
    ]);
  });

  test("reads a work", async () => {
    const { client, urls } = setup([
      json({
        key: "/works/OL82563W",
        title: "Harry Potter and the Philosopher's Stone",
        description: { type: "/type/text", value: "A boy." },
        covers: [-1, 15_155_833],
        authors: [{ author: { key: "/authors/OL23919A" } }],
      }),
    ]);

    expect(await client.getWork("OL82563W")).toEqual({
      id: "OL82563W",
      title: "Harry Potter and the Philosopher's Stone",
      subtitle: "",
      description: "A boy.",
      authorIds: ["OL23919A"],
      coverId: 15_155_833,
    });
    expect(urls).toEqual(["http://ol.test/works/OL82563W.json"]);
  });

  test("reads the editions page by page, up to the limit", async () => {
    const { client, urls } = setup([
      json({ size: 3, entries: [entry("OL1M"), entry("OL2M")] }),
      json({ size: 3, entries: [entry("OL3M")] }),
      json({ size: 3, entries: [entry("OL1M")] }),
    ]);

    const editions = await client.listEditions("OL1W");

    expect(editions.map((edition) => edition.id)).toEqual(["OL1M", "OL2M", "OL3M"]);
    expect(editions[0]).toEqual({
      id: "OL1M",
      title: "Madonna in a Fur Coat",
      subtitle: "",
      languages: ["en"],
      isbns: ["9780241293850"],
      publishDate: "2016",
      coverId: null,
    });
    expect(urls[1]).toBe("http://ol.test/works/OL1W/editions.json?limit=100&offset=2");
    expect(await client.listEditions("OL1W", { limit: 1 })).toHaveLength(1);
  });

  test("reads an author's works up to the limit and says how many there are", async () => {
    const { client, urls } = setup([json({ numFound: 209, docs: [hit] })]);

    const found = await client.listAuthorWorks("OL97057A", { limit: 1 });

    expect(found.total).toBe(209);
    expect(found.works).toHaveLength(1);
    const url = new URL(urls[0] ?? "");
    expect(url.searchParams.get("q")).toBe("author_key:OL97057A");
    expect(url.searchParams.get("sort")).toBe("editions");
    expect(url.searchParams.get("limit")).toBe("1");
  });

  test("waits and asks again when the service is busy", async () => {
    const { client, waits } = setup([
      new Response("busy", { status: 429, headers: { "retry-after": "5" } }),
      new Error("reset"),
      json({ docs: [] }),
    ]);

    expect(await client.searchAuthors("x")).toEqual([]);
    expect(waits).toEqual([5000, 2000]);
  });

  test("fails with its own error", async () => {
    const missing = setup([new Response("", { status: 404 })]);
    const garbled = setup([new Response("<html>")]);

    await expect(missing.client.getWork("OL0W")).rejects.toMatchObject({
      name: "OpenLibraryError",
      status: 404,
    });
    await expect(garbled.client.getWork("OL0W")).rejects.toBeInstanceOf(OpenLibraryError);
  });

  test("builds cover addresses", () => {
    expect(coverUrl(7, "M")).toBe("https://covers.openlibrary.org/b/id/7-M.jpg");
  });

  test("names the app, with a contact when one is set", () => {
    expect(bookSourceUserAgent("1.0.0", "")).toBe("Cevarr/1.0.0");
    expect(bookSourceUserAgent("1.0.0", "me@example.org (x)")).toBe(
      "Cevarr/1.0.0 ( me@example.org x )",
    );
  });
});
