import { readCoreSettings } from "../core-settings";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { childText, findChild, findChildren, parseXml } from "./xml";
import type { XmlNode } from "./xml";
import type { IndexerAdapter, IndexerCaps, IndexerCategory, Release, SearchOptions } from "./types";
import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";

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
  return parsed.toISOString();
}

function readAttr(node: XmlNode, name: string): string {
  return node.attributes.get(name) ?? "";
}

/** Numbers from 100000 are an indexer's own, not standard categories. */
function addStandardCategory(categories: Set<number>, value: string): void {
  const id = Number(value);
  if (Number.isInteger(id) && id > 0 && id < 100_000) {
    categories.add(id);
  }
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
  let category: { readonly id: string | null; readonly name: string } | null = null;
  const categories = new Set<number>();
  let seeders = 0;
  let leechers = 0;
  let publishDate: string | null = null;

  for (const child of item.children) {
    if (child.type !== "element") {
      continue;
    }
    switch (child.name) {
      case "size": {
        size = parseInt(child.text);
        break;
      }
      case "seeders": {
        seeders = parseInt(child.text);
        break;
      }
      case "peers": {
        leechers = parseInt(child.text);
        break;
      }
      case "guid": {
        guid = child.text;
        break;
      }
      case "link": {
        // Download link; overridden below by magneturl if present, since qBittorrent
        // wants the magnet where available.
        link = child.text;
        break;
      }
      case "category": {
        category = {
          id: readAttr(child, "name") || null,
          name: child.text || readAttr(child, "name") || "",
        };
        addStandardCategory(categories, child.text || readAttr(child, "name"));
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
          if (attrName === "infohash" || attrName === "infoHash") {
            infohash = attrValue;
          }
          if (attrName === "magneturl" && attrValue !== "") {
            link = attrValue;
          }
          if (attrName === "category") {
            addStandardCategory(categories, attrValue);
          }
          if (attrName === "seeders") {
            seeders = parseInt(attrValue);
          }
          if (attrName === "peers" || attrName === "leechers") {
            leechers = parseInt(attrValue);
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
    peers: seeders + leechers,
    infohash,
    guid,
    indexer: label,
    category,
    ...(categories.size === 0 ? {} : { categories: [...categories] }),
    publishDate,
    link,
  };
}

function categoryParams(mediaType: LibraryModule): [string, string][] {
  const categories = libraryFor(mediaType).searchCategories;
  return categories.length === 0 ? [] : [["cat", categories.join(",")]];
}

export interface TorznabAdapterOptions {
  readonly id: string;
  readonly adapterName: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly mediaScope: LibraryModule | "both";
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly fetch?: typeof globalThis.fetch;
}

export function createTorznabAdapter(options: TorznabAdapterOptions): IndexerAdapter {
  const { id, adapterName, url, apiKey, mediaScope, settings, fetch: providedFetch } = options;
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
    const { searchTimeoutMs } = readCoreSettings(settings);
    const response = await fetch(requestUrl, {
      signal: AbortSignal.timeout(searchTimeoutMs),
    });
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
      // Root is the <caps> element itself; real feeds nest entries under
      // <searching> and <categories> containers.
      let caps: XmlNode | undefined;
      if (root !== null) {
        caps = root.name === "caps" ? root : findChild(root, "caps");
      }
      const searchModes: string[] = [];
      const categories: IndexerCategory[] = [];
      if (caps !== undefined) {
        const searching = findChild(caps, "searching") ?? caps;
        for (const mode of searching.children) {
          if (mode.type !== "element") {
            continue;
          }
          const nameAttr = readAttr(mode, "name");
          if (nameAttr !== "") {
            searchModes.push(nameAttr);
          } else if (readAttr(mode, "available") === "yes") {
            searchModes.push(mode.name);
          }
        }
        const categoryContainer = findChild(caps, "categories") ?? caps;
        for (const category of findChildren(categoryContainer, "category")) {
          const name = readAttr(category, "name");
          if (name !== "") {
            categories.push({ id: readAttr(category, "id") || null, name });
          }
        }
      }
      return { searchModes, categories };
    },
    search: async (searchOptions: SearchOptions): Promise<Release[]> => {
      // Torznab modes: tvsearch/movie for scoped queries; plain search otherwise.
      const mode =
        searchOptions.mediaType === "tv" &&
        searchOptions.seasonNumber !== undefined &&
        searchOptions.episodeNumber !== undefined
          ? "tvsearch"
          : "search";
      const params: [string, string][] = [
        ["t", mode],
        ["q", searchOptions.query],
        ...categoryParams(searchOptions.mediaType),
      ];
      if (mode === "tvsearch") {
        params.push(
          ["season", String(searchOptions.seasonNumber)],
          ["ep", String(searchOptions.episodeNumber)],
        );
      }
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
    rssFeed: async (params?: {
      readonly query?: string;
      readonly mediaType?: LibraryModule;
    }): Promise<Release[]> => {
      // Torznab has no separate feed function: a search without a query
      // returns the newest releases.
      const feedParams: [string, string][] = [["t", "search"]];
      if (params?.query !== undefined && params.query !== "") {
        feedParams.push(["q", params.query]);
      }
      if (params?.mediaType !== undefined) {
        feedParams.push(...categoryParams(params.mediaType));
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
