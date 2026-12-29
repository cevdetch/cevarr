import { describe, expect, test } from "bun:test";
import { childText, findChild, findChildren, parseXml } from "../../src/core/indexers/xml";
import type { XmlNode } from "../../src/core/indexers/xml";
import { createTorznabAdapter } from "../../src/core/indexers/torznab";

function requireNode(node: XmlNode | null | undefined): XmlNode {
  if (node === null || node === undefined) {
    throw new Error("expected XML node");
  }
  return node;
}

describe("parseXml", () => {
  test("parses a simple root element", () => {
    const root = parseXml('<caps><searchMode name="tvsearch"/></caps>');
    expect(requireNode(root).name).toBe("caps");
    expect(requireNode(root).children.length).toBe(1);
    expect(requireNode(root).children[0]?.name).toBe("searchMode");
  });

  test("returns null for empty input", () => {
    expect(parseXml("")).toBeNull();
    expect(parseXml("   ")).toBeNull();
  });

  test("reads attributes and text", () => {
    const root = requireNode(parseXml('<root><category name="movies">Movies</category></root>'));
    const category = findChild(root, "category");
    expect(category).not.toBeUndefined();
    expect(category?.attributes.get("name")).toBe("movies");
    expect(childText(root, "category")).toBe("Movies");
  });

  test("handles nested elements", () => {
    const root = requireNode(parseXml("<channel><item><title>The Matrix</title><guid>abc123</guid></item></channel>"));
    const items = findChildren(root, "item");
    const [first] = items;
    if (first === undefined) {
      throw new Error("expected an item");
    }
    expect(childText(first, "title")).toBe("The Matrix");
    expect(childText(first, "guid")).toBe("abc123");
  });

  test("skips the XML declaration so the document element is the root", () => {
    const root = requireNode(
      parseXml(
        '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><item><title>A &amp; B</title></item></channel></rss>',
      ),
    );
    expect(root.name).toBe("rss");
    const channel = findChild(root, "channel");
    expect(channel).not.toBeUndefined();
    const [item] = channel === undefined ? [] : findChildren(channel, "item");
    if (item === undefined) {
      throw new Error("expected an item");
    }
    expect(childText(item, "title")).toBe("A & B");
  });

  test("strips namespace prefixes from element names", () => {
    const root = requireNode(
      parseXml('<rss><channel><item><torznab:attr name="seeders" value="42"/></item></channel></rss>'),
    );
    const channel = findChild(root, "channel");
    const [item] = channel === undefined ? [] : findChildren(channel, "item");
    if (item === undefined) {
      throw new Error("expected an item");
    }
    const attr = findChild(item, "attr");
    expect(attr?.attributes.get("value")).toBe("42");
  });
});

const emptyFetch = (async (_input: Request | URL | string): Promise<Response> =>
  new Response("", { status: 200 })) as unknown as typeof globalThis.fetch;

function testLogger(): {
  readonly debug: (message: string) => void;
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
} {
  return {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
}

function testSettings(): {
  get: (key: string) => string | undefined;
  set: (key: string, value: string) => void;
  getSecret: (key: string) => string | undefined;
  mask: (key: string) => string | undefined;
} {
  return {
    get: (): string | undefined => undefined,
    set: (): void => undefined,
    getSecret: (): string | undefined => undefined,
    mask: (): string | undefined => undefined,
  };
}

describe("createTorznabAdapter", () => {
  test("supports filters by media scope", () => {
    const both = createTorznabAdapter({
      id: "1",
      adapterName: "Both",
      url: "http://example.com",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: emptyFetch,
    });
    const moviesOnly = createTorznabAdapter({
      id: "2",
      adapterName: "Movies",
      url: "http://example.com",
      apiKey: null,
      mediaScope: "movies",
      logger: testLogger(),
      settings: testSettings(),
      fetch: emptyFetch,
    });

    expect(both.supports("movies")).toBe(true);
    expect(both.supports("tv")).toBe(true);
    expect(moviesOnly.supports("movies")).toBe(true);
    expect(moviesOnly.supports("tv")).toBe(false);
  });

  test.each([
    ["movies", "2000,5070,8000"],
    ["tv", "5000,8000"],
    ["music", "3000,8000"],
  ] as const)("%s searches and feeds ask for categories %s", async (mediaType, categories) => {
    const requests: URL[] = [];
    const recordingFetch = (async (url: string): Promise<Response> => {
      requests.push(new URL(url));
      return new Response("<rss><channel></channel></rss>");
    }) as unknown as typeof globalThis.fetch;
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Jackett",
      url: "https://idx.test/api",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: recordingFetch,
    });

    await adapter.search({ query: "title", mediaType });
    await adapter.rssFeed({ mediaType });

    expect(requests.map((url) => url.searchParams.get("cat"))).toEqual([categories, categories]);
  });

  test("the RSS feed is a search without a query", async () => {
    const requests: string[] = [];
    const recordingFetch = (async (url: string): Promise<Response> => {
      requests.push(url);
      return new Response("<rss><channel></channel></rss>");
    }) as unknown as typeof globalThis.fetch;
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Prowlarr",
      url: "https://idx.test/api",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: recordingFetch,
    });

    await adapter.rssFeed({});

    expect(requests).toEqual(["https://idx.test/api?t=search"]);
  });

  test.each([
    [
      "an error sent as a success",
      { status: 200, body: '<error code="102" description="Key s3cret is not\n premium."/>' },
      "Key … is not premium",
    ],
    ["an error without words", { status: 401, body: '<error code="100"/>' }, "error 100"],
    ["a page that is no XML", { status: 502, body: "<html><p>Bad gateway" }, "Torznab request failed: 502"],
  ])("a search fails with the reason of the indexer: %s", async (_case, { status, body }, message) => {
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Newznab",
      url: "https://idx.test/api",
      apiKey: "s3cret",
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: (async (): Promise<Response> => new Response(body, { status })) as unknown as typeof globalThis.fetch,
    });

    await expect(adapter.search({ query: "film", mediaType: "movies" })).rejects.toThrow(new Error(message));
  });

  test("search parses declared feeds with namespaced torznab attrs", async () => {
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Torlock</title>' +
      "<item><title>Oppenheimer 2023 1080p BluRay</title>" +
      "<guid>https://idx.test/t/1</guid>" +
      "<pubDate>Wed, 08 Nov 2023 23:31:08 +0000</pubDate><size>2166271375</size>" +
      "<link>magnet:?xt=urn:btih:abc123&amp;dn=Oppenheimer</link><category>2000</category>" +
      '<torznab:attr name="seeders" value="820"/>' +
      '<torznab:attr name="peers" value="64"/>' +
      '<torznab:attr name="infohash" value="abc123"/>' +
      '<torznab:attr name="size" value="2166271375"/></item></channel></rss>';
    const fakeFetch = (async (): Promise<Response> =>
      new Response(body, { status: 200 })) as unknown as typeof globalThis.fetch;
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Torlock",
      url: "https://idx.test/torznab",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: fakeFetch,
    });
    const results = await adapter.search({ query: "oppenheimer 2023", mediaType: "movies" });
    expect(results.length).toBe(1);
    const [first] = results;
    if (first === undefined) {
      throw new Error("expected a release");
    }
    expect(first.title).toBe("Oppenheimer 2023 1080p BluRay");
    expect(first.seeders).toBe(820);
    expect(first.leechers).toBe(64);
    expect(first.infohash).toBe("abc123");
    expect(first.link).toBe("magnet:?xt=urn:btih:abc123&dn=Oppenheimer");
  });

  test("search reads a usenet post", async () => {
    const body =
      '<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>' +
      "<item><title>Oppenheimer.2023.1080p.BluRay.x264-GRP</title>" +
      '<guid isPermaLink="true">https://nzb.test/details/1</guid><link>https://nzb.test/details/1</link>' +
      "<pubDate>Wed, 08 Nov 2023 23:31:08 +0000</pubDate>" +
      '<enclosure url="https://nzb.test/get/1.nzb?a=1&amp;b=2" length="2166271375" type="application/x-nzb"/>' +
      '<newznab:attr name="usenetdate" value="Tue, 07 Nov 2023 10:00:00 +0000"/></item></channel></rss>';
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "NZB site",
      url: "https://nzb.test/api",
      apiKey: null,
      mediaScope: "both",
      protocol: "usenet",
      logger: testLogger(),
      settings: testSettings(),
      fetch: (async (): Promise<Response> => new Response(body)) as unknown as typeof globalThis.fetch,
    });
    expect(await adapter.search({ query: "oppenheimer", mediaType: "movies" })).toEqual([
      {
        title: "Oppenheimer.2023.1080p.BluRay.x264-GRP",
        size: 2_166_271_375,
        seeders: 0,
        leechers: 0,
        peers: 0,
        infohash: null,
        guid: "https://nzb.test/details/1",
        indexer: "NZB site",
        category: null,
        publishDate: "2023-11-07T10:00:00.000Z",
        link: "https://nzb.test/get/1.nzb?a=1&b=2",
        protocol: "usenet",
      },
    ]);
  });

  test("search keeps every standard category an item names", async () => {
    const body =
      '<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>' +
      "<item><title>Several</title><category>3000</category><category>100012</category>" +
      "<category>7020</category>" +
      '<torznab:attr name="category" value="8000"/>' +
      '<torznab:attr name="category" value="7020"/></item>' +
      "<item><title>None</title></item></channel></rss>";
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Torlock",
      url: "https://idx.test/torznab",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: (async (): Promise<Response> => new Response(body, { status: 200 })) as unknown as typeof globalThis.fetch,
    });

    const [several, none] = await adapter.search({ query: "x", mediaType: "music" });

    expect(several?.categories).toEqual([3000, 7020, 8000]);
    expect(several?.category?.name).toBe("7020");
    expect(none?.categories).toBeUndefined();
  });

  test("fetchCaps reads searching and categories containers", async () => {
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<caps><server title="Torlock"/><searching>' +
      '<search available="yes" supportedParams="q"/>' +
      '<movie-search available="yes" supportedParams="q"/>' +
      '<tv-search available="no" supportedParams="q"/></searching>' +
      '<categories><category id="2000" name="Movies"/><category id="5000" name="TV"/></categories></caps>';
    const fakeFetch = (async (): Promise<Response> =>
      new Response(body, { status: 200 })) as unknown as typeof globalThis.fetch;
    const adapter = createTorznabAdapter({
      id: "1",
      adapterName: "Torlock",
      url: "https://idx.test/torznab",
      apiKey: null,
      mediaScope: "both",
      logger: testLogger(),
      settings: testSettings(),
      fetch: fakeFetch,
    });
    const caps = await adapter.fetchCaps();
    expect(caps.searchModes).toContain("search");
    expect(caps.searchModes).toContain("movie-search");
    expect(caps.searchModes).not.toContain("tv-search");
    expect(caps.categories).toContainEqual({ id: "2000", name: "Movies" });
    expect(caps.categories).toContainEqual({ id: "5000", name: "TV" });
  });
});
