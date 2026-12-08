import { describe, expect, test } from "bun:test";
import {
  parseXml,
  findChildren,
  findChild,
  childText,
  type XmlNode,
} from "../../src/core/indexers/xml";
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
    const root = requireNode(
      parseXml("<channel><item><title>The Matrix</title><guid>abc123</guid></item></channel>"),
    );
    const items = findChildren(root, "item");
    const [first] = items;
    if (first === undefined) {
      throw new Error("expected an item");
    }
    expect(childText(first, "title")).toBe("The Matrix");
    expect(childText(first, "guid")).toBe("abc123");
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
});
