import { IndexerSourceError, sameFeedKey } from "./source-sync";
import type { IndexerSource, SourceIndexer } from "./source-sync";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function parseList(body: string): readonly unknown[] {
  let list: unknown;
  try {
    list = JSON.parse(body);
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) {
    throw new IndexerSourceError("The answer is not a list of indexers. Check the Prowlarr URL.");
  }
  return list;
}

/** Null for one that is disabled in Prowlarr, whose feed answers with an error. */
function readIndexer(baseUrl: string, entry: unknown): SourceIndexer | null {
  if (!isRecord(entry)) {
    return null;
  }
  const { id, name, enable, protocol } = entry;
  if (typeof id !== "number" || enable !== true || (protocol !== "torrent" && protocol !== "usenet")) {
    return null;
  }
  const label = typeof name === "string" ? name.trim() : "";
  return { name: label || `Prowlarr ${String(id)}`, url: `${baseUrl}/${String(id)}/api`, protocol };
}

export const PROWLARR: IndexerSource = {
  id: "prowlarr",
  name: "Prowlarr",
  settings: { url: "indexers.prowlarrUrl", key: "indexers.prowlarrApiKey" },
  async list({ baseUrl, apiKey, fetch }) {
    const response = await fetch(`${baseUrl}/api/v1/indexer`, { headers: { "X-Api-Key": apiKey } });
    if (response.status === 401) {
      throw new IndexerSourceError("Prowlarr did not accept the API key.");
    }
    if (!response.ok) {
      throw new IndexerSourceError(`Prowlarr answered with status ${String(response.status)}.`);
    }
    return parseList(await response.text())
      .map((entry) => readIndexer(baseUrl, entry))
      .filter((indexer) => indexer !== null);
  },
  isFeed(baseUrl, url) {
    const key = sameFeedKey(url);
    const prefix = `${baseUrl}/`.toLowerCase();
    return key.startsWith(prefix) && /^\d+$/u.test(key.slice(prefix.length));
  },
};
