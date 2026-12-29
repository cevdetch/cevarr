import type { Logger } from "../logging";
import type { DownloadRepository, DownloadRow } from "./types";

/** A refusal that says the import is done or under way, so nothing is blocked. */
const NOT_BLOCKED = /already imported|already being imported|^Download \d+ not found/u;

const BLOCKED = "blocked";

export interface BlockedImport {
  readonly downloadId: number;
  readonly releaseTitle: string;
  readonly reason: string;
}

/**
 * Adds a refused import to the history, once per download and reason however
 * often it is tried. True when it was not there yet. Never throws.
 */
export function recordBlockedImport(
  context: { readonly downloads: DownloadRepository; readonly logger: Logger },
  download: DownloadRow,
  reason: string,
): boolean {
  const { downloads, logger } = context;
  if (NOT_BLOCKED.test(reason)) {
    return false;
  }
  try {
    // An import by hand can be tried before the torrent is complete.
    if (downloads.findDownload(download.id)?.status !== "completed") {
      return false;
    }
    const recorded = downloads
      .listHistory({ itemId: download.itemId ?? undefined, eventType: BLOCKED })
      .some(({ data }) => data.downloadId === download.id && data.reason === reason);
    if (!recorded) {
      downloads.createHistory({
        itemId: download.itemId,
        episodeId: download.episodeId,
        eventType: BLOCKED,
        data: { downloadId: download.id, releaseTitle: download.releaseTitle, reason },
      });
    }
    return !recorded;
  } catch (error) {
    logger.error("blocked import not recorded", {
      downloadId: download.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** The finished downloads of an item whose import was refused, with the latest reason. */
export function blockedImports(downloads: DownloadRepository, itemId: number): readonly BlockedImport[] {
  const waiting = downloads.listDownloads({ itemId, status: "completed" });
  if (waiting.length === 0) {
    return [];
  }
  // Newest first.
  const events = downloads.listHistory({ itemId, eventType: BLOCKED });
  return waiting.flatMap((download) => {
    const reason = events.find(({ data }) => data.downloadId === download.id)?.data.reason;
    return typeof reason === "string" ? [{ downloadId: download.id, releaseTitle: download.releaseTitle, reason }] : [];
  });
}
