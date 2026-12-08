import type { ModuleManifest } from "../../core/modules";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import { downloadsRoutes } from "./routes";

export const downloadsModule: ModuleManifest = {
  id: "downloads",
  name: "Downloads",
  migrations: [],
  routes: downloadsRoutes,
  nav: [{ href: "/queue", label: "Queue" }],
  jobs: [
    {
      name: "downloads.poll",
      intervalMs: 10_000,
      handler: async (context): Promise<void> => {
        const clients = context.downloads.listDownloadClients();
        for (const client of clients) {
          try {
            const adapter = createQbittorrentAdapter({
              baseUrl: client.baseUrl,
              username: client.username,
              password: client.password,
            });
            await adapter.login();
            const torrents = await adapter.listTorrents();
            for (const torrent of torrents) {
              const download = context.downloads.findDownloadByClientId(torrent.hash);
              if (download === null) {
                continue;
              }
              if (download.status === "imported") {
                continue;
              }
              if (
                torrent.state === "error" ||
                torrent.state === "stalledEU" ||
                torrent.state === "stalledDL"
              ) {
                if (download.status !== "failed") {
                  context.downloads.updateDownload(download.id, {
                    status: "failed",
                    error: `qBittorrent state: ${torrent.state}`,
                  });
                }
                continue;
              }
              if (torrent.state === "uploading" || torrent.state === "completed") {
                context.downloads.updateDownload(download.id, {
                  status: "completed",
                  progress: 1,
                  completedAt: new Date().toISOString(),
                });
                continue;
              }
              if (torrent.state === "downloading" || torrent.state === "metaDL") {
                context.downloads.updateDownload(download.id, {
                  status: "downloading",
                  progress: Math.round(torrent.progress * 100) / 100,
                });
              }
            }
          } catch (error) {
            context.logger.error("download poller failed", {
              client: client.name,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      },
    },
  ],
  events: [],
  settings: { definitions: [] },
  service: { moduleId: "downloads" },
};
