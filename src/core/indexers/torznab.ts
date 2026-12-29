import { readCoreSettings } from "../core-settings";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { IndexerRefusedError } from "./indexer-refused-error";
import { childText, findChild, findChildren, parseXml } from "./xml";
import type { XmlNode } from "./xml";
import type { IndexerAdapter, IndexerCaps, IndexerCategory, IndexerProtocol, Release, SearchOptions } from "./types";
import { holdsSeries, libraryFor } from "../libraries";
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

/** The same item read as a usenet post, whose file and date Newznab gives in places of their own. */
function asUsenet(item: XmlNode, release: Release): Release {
  const enclosure = findChild(item, "enclosure");
  const url = enclosure === undefined ? "" : readAttr(enclosure, "url");
  const length = enclosure === undefined ? "" : readAttr(enclosure, "length");
  const posted = findChildren(item, "attr").find((attr) => readAttr(attr, "name") === "usenetdate");
  return {
    ...release,
    protocol: "usenet",
    size: release.size > 0 ? release.size : parseInt(length),
    seeders: 0,
    leechers: 0,
    peers: 0,
    infohash: null,
    // The day it was posted, not the day the indexer found it.
    publishDate: (posted === undefined ? null : parseDate(readAttr(posted, "value"))) ?? release.publishDate,
    link: url === "" ? release.link : url,
  };
}

/** The releases of a search answer or feed. */
function readReleases(root: XmlNode | null, label: string, protocol: IndexerProtocol): Release[] {
  const channel = root === null ? undefined : findChild(root, "channel");
  return channel === undefined
    ? []
    : findChildren(channel, "item")
        .map((item) => {
          const release = mapRelease(item, label);
          return release !== null && protocol === "usenet" ? asUsenet(item, release) : release;
        })
        .filter((release) => release !== null);
}

function categoryParams(mediaType: LibraryModule): [string, string][] {
  const categories = libraryFor(mediaType).searchCategories;
  return categories.length === 0 ? [] : [["cat", categories.join(",")]];
}

const LONGEST_REASON = 200;

/** What an indexer says is wrong, from its `<error code description>` answer; null for any other answer. */
function refusal(root: XmlNode | null, apiKey: string | null): string | null {
  if (root?.name !== "error") {
    return null;
  }
  const description = readAttr(root, "description").replaceAll(/\s+/gu, " ").trim().replace(/\.$/u, "");
  const reason = description === "" ? `error ${readAttr(root, "code") || "without a code"}` : description;
  // Shown on pages and written to the log, where the key must not appear.
  const safe = apiKey === null || apiKey === "" ? reason : reason.replaceAll(apiKey, "…");
  return safe.length > LONGEST_REASON ? `${safe.slice(0, LONGEST_REASON)}…` : safe;
}

/** Null for an answer that is not XML, such as the error page of a proxy. */
function parseAny(body: string): XmlNode | null {
  try {
    return parseXml(body);
  } catch {
    return null;
  }
}

export interface TorznabAdapterOptions {
  readonly id: string;
  readonly adapterName: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly mediaScope: LibraryModule | "both";
  /** Torrent when left out. */
  readonly protocol?: IndexerProtocol;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly fetch?: typeof globalThis.fetch;
}

export function createTorznabAdapter(options: TorznabAdapterOptions): IndexerAdapter {
  const { id, adapterName, url, apiKey, mediaScope, protocol = "torrent", settings, fetch: providedFetch } = options;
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
    const body = await response.text();
    const root = response.ok ? parseXml(body) : parseAny(body);
    // Many indexers send their errors with status 200.
    const reason = refusal(root, apiKey);
    if (reason !== null) {
      throw new IndexerRefusedError(reason);
    }
    if (!response.ok) {
      throw new Error(`Torznab request failed: ${response.status}`);
    }
    return root;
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
        holdsSeries(searchOptions.mediaType) &&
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
        params.push(["season", String(searchOptions.seasonNumber)], ["ep", String(searchOptions.episodeNumber)]);
      }
      return readReleases(await getXml(params), adapterName, protocol);
    },
    rssFeed: async (params?: { readonly query?: string; readonly mediaType?: LibraryModule }): Promise<Release[]> => {
      // Torznab has no separate feed function: a search without a query
      // returns the newest releases.
      const feedParams: [string, string][] = [["t", "search"]];
      if (params?.query !== undefined && params.query !== "") {
        feedParams.push(["q", params.query]);
      }
      if (params?.mediaType !== undefined) {
        feedParams.push(...categoryParams(params.mediaType));
      }
      return readReleases(await getXml(feedParams), adapterName, protocol);
    },
  };
}
