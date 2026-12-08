import type { DownloadClient, DownloadRegistry } from "./types";

export function createDownloadRegistry(): DownloadRegistry {
  const clients = new Map<string, DownloadClient>();

  return {
    add(client: DownloadClient): void {
      clients.set(client.id, client);
    },
    get(id: string): DownloadClient | undefined {
      return clients.get(id);
    },
    list(): readonly DownloadClient[] {
      return [...clients.values()];
    },
    remove(id: string): void {
      clients.delete(id);
    },
  };
}
