/* eslint-disable import/max-dependencies -- undo routes compose the core services */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { PublishEvent } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import type { DownloadService, RestoreResult } from "../../core/downloads/service";
import { createDownloadRepository } from "../../core/downloads/repository";
import type { DownloadRepository } from "../../core/downloads/types";
import { undoRefusal } from "../../core/downloads/undo-rule";
import { createMediaFilesRepository } from "../../core/import/repository";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createLibraryRepository } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import { removeExclusionForItemId } from "../../core/lists/exclusions";
import { reopenReportsForRestoredItem } from "../../core/requests/reports";
import { createReleasesRepository } from "../../core/releases";
import { restoreRows } from "../../core/removed-rows";
import { registerSnapshot, takeSnapshot } from "../../core/undo";
import type { UndoDownloadPayload } from "../../core/undo";
import { redirectWithFlash } from "../flash";
import type { Flash } from "../flash";
import { keptQueueFilter } from "../queue-filter";
import { errorPage } from "./responses";
import { itemPath, libraryFor } from "../../core/libraries";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryModule } from "../../core/libraries";
import { BLOCKED_ON_REMOVAL, recordBlockEvent } from "../../core/releases/block-events";
import { monitorUndone, recordUndone } from "./undo-history";
import { enabledRefusal, fileLinkRefusal } from "./undo-overtaken";
import { undoEditResponse, undoItemsResponse } from "./undo-bulk";
import { undoMoveResponse } from "./undo-move";
import { undoRenameResponse } from "./undo-rename";
import { SWITCH_TARGETS } from "./enabled-switch";

export interface UndoRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly downloadsService: Pick<DownloadService, "restore">;
  /** Tells the media servers of files that move back. */
  readonly publish?: PublishEvent | undefined;
}

function undoDownloadFlash(snapshot: UndoDownloadPayload, unblocked: boolean): Flash {
  const { releaseTitle: title, action, previousStatus, replacedBy = null } = snapshot;
  if (action === "removed") {
    const restored = `${title} restored to the queue${unblocked ? " and unblocked" : ""}.`;
    return replacedBy === null
      ? { type: "success", message: restored }
      : {
          type: "info",
          message: `${restored} The new download (${replacedBy}) was not removed. Remove it from the queue if you don't want it.`,
        };
  }
  if (action === "paused") {
    return { type: "success", message: `${title} resumed (was paused).` };
  }
  if (action === "resumed") {
    return previousStatus === "paused"
      ? { type: "success", message: `${title} paused again.` }
      : { type: "info", message: `${title} marked ${previousStatus} in Cevarr.` };
  }
  if (replacedBy !== null) {
    return {
      type: "info",
      message: `${title} restored to ${previousStatus} in Cevarr. The replacement release (${replacedBy}) was not removed. Remove it from the queue if you don't want it.`,
    };
  }
  return { type: "success", message: `${title} returned to ${previousStatus}.` };
}

/** Lifts the block a removal added, and no other. */
function unblockRemoved(db: Database, snapshot: UndoDownloadPayload): boolean {
  const { blocked, releaseTitle } = snapshot;
  if (blocked === undefined) {
    return false;
  }
  const releases = createReleasesRepository(db);
  // An id can be used again, so the title and the time have to match as well.
  const entry = releases
    .listBlocklist()
    .find(
      (row) =>
        row.id === blocked.id &&
        row.release_title === releaseTitle &&
        row.created_at === blocked.createdAt &&
        row.reason === BLOCKED_ON_REMOVAL,
    );
  if (entry === undefined || !releases.removeFromBlocklist(entry.id)) {
    return false;
  }
  const download = createDownloadRepository(db).findDownload(snapshot.downloadId);
  recordBlockEvent(
    { downloads: createDownloadRepository(db), library: createLibraryRepository(db) },
    "release_unblocked",
    {
      itemId: entry.item_id,
      episodeId: download?.episodeId ?? null,
      releaseTitle,
      reason: entry.reason,
    },
  );
  return true;
}

const DOWNLOAD_UNDONE: Readonly<Record<UndoDownloadPayload["action"], string>> = {
  removed: "the removal from the queue of",
  paused: "the pause of",
  resumed: "the resume of",
  retried: "the search for another release for",
};

/** Why a change to a download was not undone. */
function undoRefusedFlash(
  snapshot: UndoDownloadPayload,
  result: Exclude<RestoreResult, "restored" | "gone">,
  downloads: DownloadRepository,
): Flash {
  const { releaseTitle: title, action } = snapshot;
  if (result === "taken") {
    return { type: "info", message: `${title} is already in the queue again.` };
  }
  if (result === "changed") {
    const refusal = undoRefusal(downloads, snapshot);
    return {
      type: "info",
      message: refusal?.message ?? `${title} has changed since, so nothing was changed.`,
    };
  }
  if (result === "missing") {
    return {
      type: "error",
      message: `${title} stays removed: it is no longer in the download client. Search for the release to download it again.`,
    };
  }
  const cause =
    result === "disabled"
      ? "its download client is disabled. Enable it in Settings → Download clients"
      : "the download client could not be reached or refused. Check it";
  return {
    type: "error",
    message: `${title} stays ${action}: ${cause}, then try again.`,
    action: {
      href: `/undo/${registerSnapshot(snapshot)}`,
      label: "Try again",
      method: "post",
    },
  };
}

/** What an item belonged to was removed too, so it has nothing to come back to. */
function parentGone(module: LibraryModule): {
  readonly message: string;
  readonly link: { readonly href: string; readonly label: string };
} {
  return module === "music"
    ? {
        message: "The artist of this album was removed as well. Add the artist again, then the album.",
        link: { href: "/music/add", label: "Add an artist" },
      }
    : {
        message: "The author of this book was removed as well. Add the book again.",
        link: { href: "/books/add", label: "Add a book" },
      };
}

export function withUndoRoutes(app: Elysia, deps: UndoRoutesDeps): AnyElysia {
  return app.post("/undo/:token", async ({ params, request }): Promise<Response> => {
    const snapshot = takeSnapshot(params.token);
    if (snapshot === undefined) {
      return errorPage(
        deps,
        "Undo unavailable",
        "This undo link has expired. The action can no longer be undone.",
        410,
        { href: "/", label: "Back to dashboard" },
      );
    }

    deps.logger.info("undo restore", { kind: snapshot.kind });

    switch (snapshot.kind) {
      case "item": {
        const result = restoreRows(deps.db, snapshot.removed);
        const { basePath, noun } = libraryFor(snapshot.module);
        if ("refused" in result) {
          const gone = parentGone(snapshot.module);
          return result.refused === "taken"
            ? errorPage(
                deps,
                "Undo unavailable",
                `"${snapshot.title}" cannot come back, because the same ${noun} or one of its files was added again meanwhile.`,
                409,
                { href: basePath, label: "Open the library" },
              )
            : errorPage(deps, "Undo unavailable", gone.message, 410, gone.link);
        }
        removeExclusionForItemId(deps.db, result.id);
        reopenReportsForRestoredItem(deps.db, snapshot.removed, result.id);
        recordUndone(deps.db, {
          what: "the deletion of",
          title: snapshot.title,
          itemId: result.id,
        });
        return redirectWithFlash(`${basePath}/${String(result.id)}`, {
          type: "success",
          message: `Restored "${snapshot.title}".`,
        });
      }
      case "items": {
        return undoItemsResponse(deps.db, snapshot);
      }
      case "edit": {
        return undoEditResponse(deps.db, snapshot);
      }
      case "version": {
        const result = restoreRows(deps.db, snapshot.removed);
        const { basePath, noun } = libraryFor(snapshot.module);
        if ("refused" in result) {
          return errorPage(
            deps,
            "Undo unavailable",
            result.refused === "taken"
              ? `"${snapshot.title}" cannot come back, because a version with this name was added meanwhile.`
              : `"${snapshot.title}" cannot come back, because the ${noun} was removed as well.`,
            result.refused === "taken" ? 409 : 410,
            { href: basePath, label: "Open the library" },
          );
        }
        const itemId = createVersionsRepository(deps.db).byId(result.id)?.itemId ?? null;
        recordUndone(deps.db, { what: "the removal of the version", title: snapshot.title, itemId });
        return redirectWithFlash(itemId === null ? basePath : itemPath(snapshot.module, itemId), {
          type: "success",
          message: `Restored "${snapshot.title}".`,
        });
      }
      case "indexer": {
        const result = restoreRows(deps.db, snapshot.removed);
        if ("refused" in result) {
          return errorPage(deps, "Undo unavailable", `Indexer "${snapshot.name}" cannot come back.`, 409, {
            href: "/settings?section=indexers",
            label: "Back to indexers",
          });
        }
        recordUndone(deps.db, {
          what: "the deletion of the indexer",
          title: snapshot.name,
        });
        return redirectWithFlash("/settings?section=indexers", {
          type: "success",
          message: `Indexer "${snapshot.name}" restored.`,
        });
      }
      case "downloadClient": {
        const repository = createDownloadRepository(deps.db);
        repository.createDownloadClient({
          name: snapshot.client.name,
          type: snapshot.client.type,
          baseUrl: snapshot.client.baseUrl,
          username: snapshot.client.username,
          password: snapshot.client.password,
          categoryMap: snapshot.client.categoryMap,
          pathMapping: snapshot.client.pathMapping,
          enabled: snapshot.client.enabled,
        });
        recordUndone(deps.db, {
          what: "the deletion of the download client",
          title: snapshot.client.name,
        });
        return redirectWithFlash("/settings?section=download-clients", {
          type: "success",
          message: `Download client "${snapshot.client.name}" restored.`,
        });
      }
      case "qualityProfile": {
        const result = restoreRows(deps.db, snapshot.removed);
        if ("refused" in result) {
          return errorPage(deps, "Undo unavailable", `Quality profile "${snapshot.name}" cannot come back.`, 409, {
            href: "/settings?section=quality-profiles",
            label: "Back to quality profiles",
          });
        }
        recordUndone(deps.db, {
          what: "the deletion of the quality profile",
          title: snapshot.name,
        });
        return redirectWithFlash("/settings?section=quality-profiles", {
          type: "success",
          message: `Quality profile "${snapshot.name}" restored.`,
        });
      }
      case "customFormat": {
        const result = restoreRows(deps.db, snapshot.removed);
        if ("refused" in result) {
          return errorPage(deps, "Undo unavailable", `Custom format "${snapshot.name}" cannot come back.`, 409, {
            href: "/settings?section=custom-formats",
            label: "Back to custom formats",
          });
        }
        recordUndone(deps.db, {
          what: "the deletion of the custom format",
          title: snapshot.name,
        });
        return redirectWithFlash("/settings?section=custom-formats", {
          type: "success",
          message: `Custom format "${snapshot.name}" restored.`,
        });
      }
      case "rootFolder": {
        const library = createLibraryRepository(deps.db);
        library.addRootFolder(snapshot.folder.module, snapshot.folder.path);
        recordUndone(deps.db, {
          what: "the removal of the root folder",
          title: snapshot.folder.path,
        });
        return redirectWithFlash("/settings?section=root-folders", {
          type: "success",
          message: `Root folder "${snapshot.folder.path}" restored.`,
        });
      }
      case "monitor": {
        const library = createLibraryRepository(deps.db);
        const versions = createVersionsRepository(deps.db);
        deps.db.transaction(() => {
          for (const [itemId, monitored] of snapshot.previous) {
            library.updateItemMonitor(itemId, monitored);
          }
          for (const [seasonId, monitored] of snapshot.seasons ?? []) {
            library.updateSeasonMonitor(seasonId, monitored);
          }
          for (const episodeId of snapshot.episodes ?? []) {
            library.updateEpisodeMonitor(episodeId, true);
          }
          for (const [episodeId, monitored] of snapshot.previousEpisodes ?? []) {
            library.updateEpisodeMonitor(episodeId, monitored);
          }
          for (const [versionId, monitored] of snapshot.versions ?? []) {
            versions.update(versionId, { monitor: monitored });
          }
        })();
        recordUndone(deps.db, monitorUndone(deps.db, snapshot));
        const path = snapshot.module === "both" ? "/" : libraryFor(snapshot.module).basePath;
        return redirectWithFlash(snapshot.backHref ?? path, {
          type: "success",
          message: "Monitoring restored.",
        });
      }
      case "blocklist": {
        const repository = createReleasesRepository(deps.db);
        const repositories = {
          downloads: createDownloadRepository(deps.db),
          library: createLibraryRepository(deps.db),
        };
        for (const entry of snapshot.entries) {
          repository.addToBlocklist(entry);
          recordBlockEvent(repositories, "release_blocked", {
            itemId: entry.itemId,
            episodeId: null,
            releaseTitle: entry.releaseTitle,
            reason: entry.reason,
          });
        }
        const [first, ...others] = snapshot.entries;
        if (first !== undefined) {
          recordUndone(
            deps.db,
            others.length === 0
              ? { what: "the unblock of", releaseTitle: first.releaseTitle, itemId: first.itemId }
              : { what: `the unblock of ${String(snapshot.entries.length)} releases` },
          );
        }
        return redirectWithFlash("/settings?section=blocklist", {
          type: "success",
          message:
            snapshot.entries.length === 1
              ? `${snapshot.entries[0]?.releaseTitle ?? ""} blocked again.`
              : `${String(snapshot.entries.length)} releases blocked again.`,
        });
      }
      case "download": {
        const result = await deps.downloadsService.restore(snapshot);
        const queue = `/queue${keptQueueFilter(request)}`;
        if (result === "gone") {
          return errorPage(deps, "Undo unavailable", "That download no longer exists.", 410, {
            href: queue,
            label: "Back to queue",
          });
        }
        if (result === "restored") {
          const download = createDownloadRepository(deps.db).findDownload(snapshot.downloadId);
          recordUndone(deps.db, {
            what: DOWNLOAD_UNDONE[snapshot.action],
            releaseTitle: snapshot.releaseTitle,
            itemId: download?.itemId ?? null,
            episodeId: download?.episodeId ?? null,
          });
        }
        return redirectWithFlash(
          queue,
          result === "restored"
            ? undoDownloadFlash(snapshot, unblockRemoved(deps.db, snapshot))
            : undoRefusedFlash(snapshot, result, createDownloadRepository(deps.db)),
        );
      }
      case "fileLink": {
        const mediaFiles = createMediaFilesRepository(deps.db);
        const { itemId, mediaFileId, before, after } = snapshot;
        const series = createLibraryRepository(deps.db).findItemById(itemId);
        const seriesHref = itemPath(series?.module ?? "tv", itemId);
        const refuse = (message: string): Response =>
          errorPage(deps, "Undo unavailable", message, 410, {
            href: seriesHref,
            label: "Back to the series",
          });
        const refusal = fileLinkRefusal(deps.db, snapshot);
        if (refusal !== null) {
          return refuse(refusal);
        }
        const links = mediaFiles.findEpisodeIds(mediaFileId);
        deps.db.transaction(() => {
          for (const episodeId of links) {
            mediaFiles.unlinkEpisode({ mediaFileId, episodeId });
          }
          for (const episodeId of before) {
            mediaFiles.linkEpisode({ mediaFileId, episodeId });
          }
          mediaFiles.setEpisodesByHand(mediaFileId, snapshot.beforeByHand);
          recordUndone(deps.db, {
            what: "the episode change of",
            title: snapshot.title,
            itemId,
          });
        })();
        return redirectWithFlash(seriesHref, {
          type: "success",
          message: before.length === 0 && after.length > 0 ? "Link removed." : "Episodes restored.",
        });
      }
      case "move": {
        return undoMoveResponse(deps, snapshot);
      }
      case "rename": {
        return undoRenameResponse(deps, snapshot);
      }
      case "enabled": {
        const { target, id, name, before } = snapshot;
        const { noun, section } = SWITCH_TARGETS[target];
        const refusal = enabledRefusal(deps.db, snapshot);
        if (refusal !== null) {
          return errorPage(deps, "Undo unavailable", refusal, 410, {
            href: section,
            label: "Back to the list",
          });
        }
        if (target === "indexer") {
          createIndexerRegistry(deps.db, deps.logger, deps.settings).update(id, {
            enabled: before,
          });
        } else {
          createDownloadRepository(deps.db).updateDownloadClient(id, { enabled: before });
        }
        recordUndone(deps.db, {
          what: `the ${before ? "disabling" : "enabling"} of the ${noun.toLowerCase()}`,
          title: name,
        });
        return redirectWithFlash(section, {
          type: "success",
          message: `${noun} "${name}" ${before ? "enabled" : "disabled"} again.`,
        });
      }
      default: {
        return errorPage(deps, "Undo unavailable", "This undo link has expired.", 410);
      }
    }
  });
}
