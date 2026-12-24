import type { Database } from "bun:sqlite";
import { createDownloadRepository } from "../../core/downloads/repository";
import type { DownloadRepository } from "../../core/downloads/types";
import { createMediaFilesRepository } from "../../core/import/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { createReleasesRepository } from "../../core/releases";
import type {
  UndoDownloadPayload,
  UndoFileLinkPayload,
  UndoMonitorPayload,
  UndoSnapshot,
} from "../../core/undo";

/** Why a saved file link can no longer be undone, or null while it can. */
export function fileLinkRefusal(db: Database, snapshot: UndoFileLinkPayload): string | null {
  const mediaFiles = createMediaFilesRepository(db);
  const { itemId, mediaFileId, before, after } = snapshot;
  const file = mediaFiles.findMediaFilesByItem(itemId).find((row) => row.id === mediaFileId);
  if (
    file?.path !== snapshot.path ||
    file.size !== snapshot.size ||
    file.importedAt !== snapshot.importedAt
  ) {
    return "This is no longer the file that was linked. Nothing was changed.";
  }
  const episodes = new Set(
    createLibraryRepository(db)
      .findEpisodesBySeries(itemId)
      .map((episode) => episode.id),
  );
  if (![...before, ...after].every((episodeId) => episodes.has(episodeId))) {
    return "An episode of this file is no longer in the series. Nothing was changed.";
  }
  const links = mediaFiles.findEpisodeIds(mediaFileId);
  if (
    !file.episodesByHand ||
    links.length !== after.length ||
    !after.every((episodeId) => links.includes(episodeId))
  ) {
    return "The episodes of this file were changed after that save. Nothing was changed.";
  }
  return null;
}

export function downloadOvertaken(
  downloads: DownloadRepository,
  snapshot: UndoDownloadPayload,
): boolean {
  const download = downloads.findDownload(snapshot.downloadId);
  if (download === null) {
    return true;
  }
  if (snapshot.action === "removed") {
    // Back in the queue already, as this download or as a newer one of the same torrent.
    const newest = downloads.findDownloadByClientId(download.clientId);
    return (
      download.status !== "deleted" ||
      (newest !== null &&
        newest.id !== download.id &&
        newest.status !== "deleted" &&
        newest.status !== "failed")
    );
  }
  return (
    download.status === "imported" ||
    (download.status === "deleted" && (snapshot.replacedBy ?? null) === null)
  );
}

/** Every item and episode is monitored as it was before the change. */
function monitorRestored(db: Database, snapshot: UndoMonitorPayload): boolean {
  const library = createLibraryRepository(db);
  const unmonitored = db
    .query<{ total: number }, [string]>(
      "SELECT COUNT(*) AS total FROM episodes WHERE monitored = 0 AND id IN (SELECT value FROM json_each(?))",
    )
    .get(JSON.stringify(snapshot.episodes ?? []));
  return (
    unmonitored?.total === 0 &&
    [...snapshot.previous].every(
      ([itemId, monitored]) => library.findItemById(itemId)?.monitor === monitored,
    )
  );
}

/** Whether a change has been undone or replaced since, so Undo is not offered for it. */
export function isOvertaken(db: Database): (snapshot: UndoSnapshot) => boolean {
  return (snapshot) => {
    if (snapshot.kind === "blocklist") {
      const releases = createReleasesRepository(db);
      return snapshot.entries.every((entry) => releases.isBlocklisted(entry.releaseTitle));
    }
    if (snapshot.kind === "download") {
      return downloadOvertaken(createDownloadRepository(db), snapshot);
    }
    if (snapshot.kind === "fileLink") {
      return fileLinkRefusal(db, snapshot) !== null;
    }
    return snapshot.kind === "monitor" && monitorRestored(db, snapshot);
  };
}
