import type { IndexerProtocol } from "../indexers/types";
import type { DownloadClientRow } from "./types";

interface ClientType {
  /** Stored with each client. */
  readonly id: string;
  readonly name: string;
  readonly protocol: IndexerProtocol;
}

/** The programs that can be added as a download client; the first is the usual one. */
export const CLIENT_TYPES: readonly [ClientType, ...ClientType[]] = [
  { id: "qbittorrent", name: "qBittorrent", protocol: "torrent" },
  { id: "sabnzbd", name: "SABnzbd", protocol: "usenet" },
];

/** What a download client takes. */
export function clientProtocol({ type }: Pick<DownloadClientRow, "type">): IndexerProtocol {
  return CLIENT_TYPES.find((known) => known.id === type)?.protocol ?? "torrent";
}

/** What can be downloaded with the enabled clients. Torrents when there is none, so that a search shows something. */
export function offeredProtocols(
  clients: readonly Pick<DownloadClientRow, "type" | "enabled">[],
): ReadonlySet<IndexerProtocol> {
  const enabled = clients.filter((client) => client.enabled);
  return new Set(enabled.length === 0 ? ["torrent" as const] : enabled.map((client) => clientProtocol(client)));
}
