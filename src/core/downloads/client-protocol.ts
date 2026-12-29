import type { IndexerProtocol } from "../indexers/types";
import type { DownloadClientRow } from "./types";

/** The client types that take usenet posts; every other one takes torrents. */
const USENET_CLIENTS: ReadonlySet<string> = new Set(["sabnzbd"]);

/** What a download client takes. */
export function clientProtocol({ type }: Pick<DownloadClientRow, "type">): IndexerProtocol {
  return USENET_CLIENTS.has(type) ? "usenet" : "torrent";
}

/** What can be downloaded with the enabled clients. Torrents when there is none, so that a search shows something. */
export function offeredProtocols(
  clients: readonly Pick<DownloadClientRow, "type" | "enabled">[],
): ReadonlySet<IndexerProtocol> {
  const enabled = clients.filter((client) => client.enabled);
  return new Set(enabled.length === 0 ? ["torrent" as const] : enabled.map((client) => clientProtocol(client)));
}
