import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { parseXml, findChildren, findChild, childText, type XmlNode } from "./xml";
import type { IndexerAdapter, IndexerCaps, Release, SearchOptions } from "./types";

function parseInt(value: string, fallback = 0): number {
  const parsed = Number(value);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return fallback;
}

function parseDate(value: string): string | null {
  if (value === "") {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return value;
}

function readAttr(node: XmlNode, name: string): string {
  return node.attributes.get(name) ?? "";
}

function mapRelease(item: XmlNode, label: string): Release | null {
  const title = childText(item, "title");
  if (title === "") {
    return null;
  }

  let size = 0;
  let infohash: string | null = null;
  let guid: string | null = null;
  let link: string | null = null;
  let category: string | null = null;
  let seeders = 0;
  let leechers = 0;
  let publishDate: string | null = null;

  for (const child of item.children) {
    if (child.type !== "element") {
      continue;
    }
    switch (child.name) {
      case "size": {
        size = parseInt(childText(child, "size"));
        break;
      }
      case "seeders": {
        seeders = parseInt(childText(child, "seeders"));
        break;
      }
      case "peers": {
        leechers = parseInt(childText(child, "peers"));
        break;
      }
      case "guid": {
        guid = child.text;
        break;
      }
      case "link": {
        link = child.text;
        break;
      }
      case "category": {
        category = child.text || readAttr(child, "name") || null;
        break;
      }
      case "pubDate": {
        publishDate = parseDate(child.text);
        break;
      }
      default: {
        if (child.name === "attr") {
          const attrName = readAttr(child, "name");
          const attrValue = readAttr(child, "value");
          if (attrName === "size" && size === 0) {
            size = parseInt(attrValue);
          }
          if (attrName === "infoHash") {
            infohash = attrValue;
          }
        }
      }
    }
  }

  if (infohash === null && guid !== null) {
    infohash = guid;
  }

  return {
    title,
    size,
    seeders,
    leechers,
    infohash,
    guid,
    indexer: label,
    category,
    publishDate,
    link,
  };
}

export interface TorznabAdapterOptions {
  readonly id: string;
  readonly adapterName: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly mediaScope: "movies" | "tv" | "both";
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly fetch?: typeof globalThis.fetch;
}

export function createTorznabAdapter(options: TorznabAdapterOptions): IndexerAdapter {
  const { id, adapterName, url, apiKey, mediaScope, fetch: providedFetch } = options;
  const fetch = providedFetch ?? globalThis.fetch;

  function buildUrl(params: readonly [string, string][]): string {
    const searchParams = new URLSearchParams();
    if (apiKey !== null && apiKey !== "") {
      searchParams.set("apikey", apiKey);
    }
    for (const [key, value] of params) {
      searchParams.set(key, value);
    }
    return `${url}?${searchParams.toString()}`;
  }

  async function getXml(queryParams: readonly [string, string][]): Promise<XmlNode | null> {
    const requestUrl = buildUrl(queryParams);
    const response = await fetch(requestUrl);
    if (!response.ok) {
      throw new Error(`Torznab request failed: ${response.status}`);
    }
    const body = await response.text();
    return parseXml(body);
  }

  return {
    id,
    name: adapterName,
    url,
    mediaScope,
    supports: (mediaType): boolean => mediaScope === "both" || mediaScope === mediaType,
    fetchCaps: async (): Promise<IndexerCaps> => {
      const root = await getXml([["t", "caps"]]);
      const searchModes: string[] = [];
      const categories: string[] = [];
      if (root !== null) {
        const caps = findChild(root, "caps");
        if (caps !== undefined) {
          for (const mode of findChildren(caps, "searchMode")) {
            const value = readAttr(mode, "name");
            if (value !== "") {
              searchModes.push(value);
            }
          }
          for (const category of findChildren(caps, "category")) {
            const value = readAttr(category, "name");
            if (value !== "") {
              categories.push(value);
            }
          }
        }
      }
      return { searchModes, categories };
    },
    search: async (searchOptions: SearchOptions): Promise<Release[]> => {
      const params: [string, string][] = [
        ["t", "search"],
        ["q", searchOptions.query],
      ];
      const root = await getXml(params);
      const releases: Release[] = [];
      if (root !== null) {
        const channel = findChild(root, "channel");
        if (channel !== undefined) {
          for (const item of findChildren(channel, "item")) {
            const release = mapRelease(item, adapterName);
            if (release !== null) {
              releases.push(release);
            }
          }
        }
      }
      return releases;
    },
    rssFeed: async (params?: { readonly query?: string }): Promise<Release[]> => {
      const feedParams: [string, string][] = [["t", "rss"]];
      if (params?.query !== undefined && params.query !== "") {
        feedParams.push(["q", params.query]);
      }
      const root = await getXml(feedParams);
      const releases: Release[] = [];
      if (root !== null) {
        const channel = findChild(root, "channel");
        if (channel !== undefined) {
          for (const item of findChildren(channel, "item")) {
            const release = mapRelease(item, adapterName);
            if (release !== null) {
              releases.push(release);
            }
          }
        }
      }
      return releases;
    },
  };
}
