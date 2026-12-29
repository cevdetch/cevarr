import { IndexerSourceError, sameFeedKey } from "./source-sync";
import type { IndexerSource, SourceIndexer } from "./source-sync";
import { childText, findChildren, parseXml } from "./xml";

/** The feed that searches every tracker at once. */
const AGGREGATE_ID = "all";

function feedUrl(baseUrl: string, trackerId: string): string {
  return `${baseUrl}/api/v2.0/indexers/${encodeURIComponent(trackerId)}/results/torznab/api`;
}

function readTrackers(baseUrl: string, body: string): readonly SourceIndexer[] {
  const root = parseXml(body);
  if (root?.name === "error") {
    // Jackett reports a wrong key this way, with status 200.
    throw new IndexerSourceError(`Jackett answered: ${root.attributes.get("description") ?? "unknown error"}.`);
  }
  if (root?.name !== "indexers") {
    throw new IndexerSourceError("The answer is not a list of trackers. Check the Jackett URL.");
  }
  const trackers = new Map<string, SourceIndexer>();
  for (const node of findChildren(root, "indexer")) {
    const id = node.attributes.get("id") ?? "";
    if (id !== "" && node.attributes.get("configured") === "true") {
      const name = childText(node, "title").trim() || id;
      trackers.set(id, { name, url: feedUrl(baseUrl, id), protocol: "torrent" });
    }
  }
  return [...trackers.values()];
}

export const JACKETT: IndexerSource = {
  id: "jackett",
  name: "Jackett",
  settings: { url: "indexers.jackettUrl", key: "indexers.jackettApiKey" },
  async list({ baseUrl, apiKey, fetch }) {
    // The JSON list at /api/v2.0/indexers wants a dashboard session; this one takes the key.
    const query = new URLSearchParams({ apikey: apiKey, t: "indexers", configured: "true" });
    const response = await fetch(`${feedUrl(baseUrl, AGGREGATE_ID)}?${query.toString()}`);
    if (!response.ok) {
      throw new IndexerSourceError(`Jackett answered with status ${String(response.status)}.`);
    }
    return readTrackers(baseUrl, await response.text());
  },
  isFeed(baseUrl, url) {
    const key = sameFeedKey(url);
    return (
      key.startsWith(`${baseUrl}/api/v2.0/indexers/`.toLowerCase()) &&
      key !== sameFeedKey(feedUrl(baseUrl, AGGREGATE_ID))
    );
  },
  aggregateUrl: (baseUrl) => feedUrl(baseUrl, AGGREGATE_ID),
};
