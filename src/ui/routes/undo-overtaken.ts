import type { Database } from "bun:sqlite";
import { createDownloadRepository } from "../../core/downloads/repository";
import { undoRefusal } from "../../core/downloads/undo-rule";
import type { DownloadRepository } from "../../core/downloads/types";
import { createMediaFilesRepository } from "../../core/import/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import { isEditOvertaken } from "../../core/library/bulk-edit";
import { moveUndoRefusal } from "../../core/library/move";
import { isRenameCurrent } from "../../core/library/rename";
import { createReleasesRepository } from "../../core/releases";
import type {
  UndoDownloadPayload,
  UndoEnabledPayload,
  UndoFileLinkPayload,
  UndoMonitorPayload,
  UndoSnapshot,
} from "../../core/undo";
import { findSwitch } from "./enabled-switch";

/** Why a saved file link can no longer be undone, or null while it can. */
export function fileLinkRefusal(db: Database, snapshot: UndoFileLinkPayload): string | null {
  const mediaFiles = createMediaFilesRepository(db);
  const { itemId, mediaFileId, before, after } = snapshot;
  const file = mediaFiles.findMediaFilesByItem(itemId).find((row) => row.id === mediaFileId);
  if (file?.path !== snapshot.path || file.size !== snapshot.size || file.importedAt !== snapshot.importedAt) {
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
  if (!file.episodesByHand || links.length !== after.length || !after.every((episodeId) => links.includes(episodeId))) {
    return "The episodes of this file were changed after that save. Nothing was changed.";
  }
  return null;
}

/** Why an enable or disable can no longer be undone, or null while it can. */
export function enabledRefusal(db: Database, snapshot: UndoEnabledPayload): string | null {
  const row = findSwitch(db, snapshot.target, snapshot.id);
  if (row === null || row.name !== snapshot.name || row.url !== snapshot.url) {
    return `${snapshot.name} was removed or changed after that. Nothing was changed.`;
  }
  return row.enabled === snapshot.before ? `${snapshot.name} is already as it was. Nothing was changed.` : null;
}

export function downloadOvertaken(downloads: DownloadRepository, snapshot: UndoDownloadPayload): boolean {
  return undoRefusal(downloads, snapshot) !== null;
}

function mapRestored(
  db: Database,
  table: "seasons" | "episodes",
  entries: ReadonlyMap<number, boolean> | undefined,
): boolean {
  if (entries === undefined || entries.size === 0) {
    return true;
  }
  const rows = db
    .query<{ id: number; monitored: number }, [string]>(
      `SELECT id, monitored FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...entries.keys()]));
  const current = new Map(rows.map(({ id, monitored }) => [id, monitored !== 0]));
  return [...entries].every(([id, monitored]) => !current.has(id) || current.get(id) === monitored);
}

/** Every item, season, episode and version is monitored as it was before the change. */
function monitorRestored(db: Database, snapshot: UndoMonitorPayload): boolean {
  const library = createLibraryRepository(db);
  const versions = createVersionsRepository(db);
  const unmonitored = db
    .query<{ total: number }, [string]>(
      "SELECT COUNT(*) AS total FROM episodes WHERE monitored = 0 AND id IN (SELECT value FROM json_each(?))",
    )
    .get(JSON.stringify(snapshot.episodes ?? []));
  return (
    unmonitored?.total === 0 &&
    mapRestored(db, "seasons", snapshot.seasons) &&
    mapRestored(db, "episodes", snapshot.previousEpisodes) &&
    [...snapshot.previous].every(([itemId, monitored]) => library.findItemById(itemId)?.monitor === monitored) &&
    [...(snapshot.versions ?? [])].every(([versionId, monitored]) => versions.byId(versionId)?.monitor === monitored)
  );
}

/** Whether a change has been undone or replaced since, so Undo is not offered for it. */
export function isOvertaken(db: Database): (snapshot: UndoSnapshot) => boolean {
  return (snapshot) => {
    if (snapshot.kind === "blocklist") {
      const releases = createReleasesRepository(db);
      return snapshot.entries.every((entry) => releases.isBlocklistCovered(entry.releaseTitle, entry.infoHash));
    }
    if (snapshot.kind === "download") {
      return downloadOvertaken(createDownloadRepository(db), snapshot);
    }
    if (snapshot.kind === "fileLink") {
      return fileLinkRefusal(db, snapshot) !== null;
    }
    if (snapshot.kind === "move") {
      return moveUndoRefusal(db, snapshot) !== null;
    }
    if (snapshot.kind === "edit") {
      return isEditOvertaken(db, snapshot);
    }
    if (snapshot.kind === "rename") {
      return !snapshot.titles.some((title) => isRenameCurrent(db, title));
    }
    if (snapshot.kind === "enabled") {
      return enabledRefusal(db, snapshot) !== null;
    }
    return snapshot.kind === "monitor" && monitorRestored(db, snapshot);
  };
}
