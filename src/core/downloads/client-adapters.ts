import type { DownloadClient } from "./client";
import { createQbittorrentAdapter } from "./qbittorrent";
import { createSabnzbdAdapter } from "./sabnzbd";
import type { DownloadClientRow } from "./types";

export interface AdapterOptions {
  /** How long one request may take, in milliseconds. */
  readonly timeoutMs?: number;
  /** The same for adding a release, which the client may answer late. */
  readonly addTimeoutMs?: number;
  /** Ends every request at once. */
  readonly signal?: AbortSignal;
}

type Access = Pick<DownloadClientRow, "baseUrl" | "username" | "password"> & AdapterOptions;

/** One line for each client Cevarr can talk to, by the type stored with it. */
const ADAPTERS: ReadonlyMap<string, (access: Access) => DownloadClient> = new Map([
  ["qbittorrent", createQbittorrentAdapter],
  ["sabnzbd", createSabnzbdAdapter],
]);

export function createClientAdapter(client: DownloadClientRow, options: AdapterOptions = {}): DownloadClient {
  const create = ADAPTERS.get(client.type);
  if (create === undefined) {
    throw new Error(`Cevarr does not know the download client type "${client.type}".`);
  }
  const { baseUrl, username, password } = client;
  return create({ baseUrl, username, password, ...options });
}
