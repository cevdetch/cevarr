import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import type { DownloadRepository, LibraryRepository, ReleasesRepository } from "../../core/index";
import { createQbittorrentAdapter } from "./qbittorrent";

export interface DownloadService {
  readonly grab: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
  }) => Promise<void>;
  readonly failDownload: (downloadId: number, reason: string) => void;
  readonly pause: (downloadId: number) => Promise<void>;
  readonly resume: (downloadId: number) => Promise<void>;
  readonly delete: (downloadId: number, deleteFiles: boolean) => Promise<void>;
  readonly poll: () => Promise<void>;
}

interface DownloadServiceOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly settings: SettingsService;
  readonly logger: Logger;
}

export function createDownloadService(options: DownloadServiceOptions): DownloadService {
  const { downloads, library, releases, settings, logger } = options;

  function clientAdapter(downloadClientId: number): ReturnType<typeof createQbittorrentAdapter> {
    const clientRow = downloads.findDownloadClient(downloadClientId);
    if (clientRow === null) {
      throw new Error(`Download client "${downloadClientId}" not found.`);
    }
    return createQbittorrentAdapter({
      baseUrl: clientRow.baseUrl,
      username: clientRow.username,
      password: clientRow.password,
    });
  }

  async function grab(input: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
  }): Promise<void> {
    const { itemId, releaseTitle, link } = input;
    const item = library.findItemById(itemId);
    if (item === null || (item.module !== "movies" && item.module !== "tv")) {
      return;
    }

    const clientIdRaw = settings.get("downloads.defaultClient");
    if (clientIdRaw === undefined) {
      throw new Error("No default download client configured.");
    }
    const clientId = Number(clientIdRaw);
    const clientRow = downloads.findDownloadClient(clientId);
    if (clientRow === null) {
      throw new Error(`Download client "${clientId}" not found.`);
    }

    const adapter = createQbittorrentAdapter({
      baseUrl: clientRow.baseUrl,
      username: clientRow.username,
      password: clientRow.password,
    });

    let clientHash: string;
    try {
      clientHash = await adapter.addTorrent({
        urls: link,
        category: "cevarr",
        savePath: null,
      });
    } catch (error) {
      throw new Error(
        `Failed to send to download client: ${error instanceof Error ? error.message : "unknown error"}.`,
        { cause: error },
      );
    }

    const existing = downloads.findDownloadByClientId(clientHash);
    if (existing !== null) {
      throw new Error("Release already grabbed.");
    }

    downloads.createDownload({
      itemId,
      episodeId: null,
      indexerId: null,
      downloadClientId: clientRow.id,
      releaseTitle,
      clientId: clientHash,
      category: "cevarr",
      status: "grabbed",
      size: 0,
    });

    downloads.createHistory({
      itemId,
      episodeId: null,
      eventType: "grab",
      data: { clientId: clientHash, title: releaseTitle },
    });

    library.updateItemStatus(itemId, "downloading");
  }

  function failDownload(downloadId: number, reason: string): void {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return;
    }
    const { itemId } = download;

    const attempts = (download.attempts ?? 0) + 1;

    downloads.updateDownload(downloadId, {
      status: "failed",
      error: reason,
      attempts,
    });

    downloads.createHistory({
      itemId,
      episodeId: download.episodeId ?? null,
      eventType: "failure",
      data: { releaseTitle: download.releaseTitle, reason, attempts },
    });

    // Blocklist the release once; do not add duplicate blocklist entries.
    if (attempts === 1) {
      releases.addToBlocklist({
        itemId,
        releaseTitle: download.releaseTitle,
        indexerId: download.indexerId ?? null,
        reason,
      });
    }

    if (itemId !== null) {
      library.updateItemStatus(itemId, "missing");
    }
  }

  async function pause(downloadId: number): Promise<void> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return;
    }
    const adapter = clientAdapter(download.downloadClientId);
    try {
      await adapter.login();
      await adapter.pauseTorrent(download.clientId);
    } catch (error) {
      logger.error("download pause failed", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    downloads.updateDownload(downloadId, { status: "paused" });
  }

  async function resume(downloadId: number): Promise<void> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return;
    }
    const adapter = clientAdapter(download.downloadClientId);
    try {
      await adapter.login();
      await adapter.resumeTorrent(download.clientId);
    } catch (error) {
      logger.error("download resume failed", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    downloads.updateDownload(downloadId, { status: "downloading" });
  }

  async function del(downloadId: number, deleteFiles: boolean): Promise<void> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return;
    }
    const adapter = clientAdapter(download.downloadClientId);
    try {
      await adapter.login();
      await adapter.deleteTorrent(download.clientId, deleteFiles);
    } catch (error) {
      logger.error("download delete failed", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    downloads.updateDownload(downloadId, { status: "deleted" });
  }

  async function pollClient(client: {
    readonly id: number;
    readonly name: string;
    readonly baseUrl: string;
    readonly username: string;
    readonly password: string;
  }): Promise<void> {
    try {
      const adapter = createQbittorrentAdapter({
        baseUrl: client.baseUrl,
        username: client.username,
        password: client.password,
      });
      await adapter.login();
      const torrents = await adapter.listTorrents();
      for (const torrent of torrents) {
        const download = downloads.findDownloadByClientId(torrent.hash);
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
            failDownload(download.id, `qBittorrent state: ${torrent.state}`);
          }
          continue;
        }
        if (torrent.state === "uploading" || torrent.state === "completed") {
          downloads.updateDownload(download.id, {
            status: "completed",
            progress: 1,
            completedAt: new Date().toISOString(),
          });
          continue;
        }
        if (torrent.state === "downloading" || torrent.state === "metaDL") {
          downloads.updateDownload(download.id, {
            status: "downloading",
            progress: Math.round(torrent.progress * 100) / 100,
          });
        }
      }
    } catch (error) {
      logger.error("download poller failed", {
        client: client.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function poll(): Promise<void> {
    const clients = downloads.listDownloadClients();
    await Promise.all(
      clients.map(async (client) => {
        await pollClient(client);
      }),
    );
  }

  return { grab, failDownload, pause, resume, delete: del, poll };
}
