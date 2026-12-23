/* eslint-disable import/max-dependencies -- undo routes compose the core services */
import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import type { DownloadService, RestoreResult } from "../../core/downloads/service";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createLibraryRepository } from "../../core/library/repository";
import { createMusicRepository } from "../../core/music/repository";
import { createReleasesRepository } from "../../core/releases";
import {
  registerSnapshot,
  takeSnapshot,
  type UndoAlbumSnapshot,
  type UndoDownloadPayload,
} from "../../core/undo";
import { redirectWithFlash, type Flash } from "../flash";
import { errorPage } from "./responses";
import { libraryFor } from "../../core/libraries";

export interface UndoRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  /**
   * Downloads service used to replay pause/resume on the client when a
   * download undo restores a paused/resumed state. Optional for the same
   * reason DownloadsDeps.downloadsService is: shell-only boots (tests that
   * never reach the queue) omit it, and the undo then marks locally with
   * honest copy.
   */
  readonly downloadsService?: DownloadService;
}

/**
 * A successful retry replaces the old row: status "deleted" with error
 * `Replaced by <next title>` (downloads/service.ts). Undo only resets the
 * old row's status — the grabbed replacement is untouched — so detect the
 * replaced row from its error at restore time and say so.
 */
function replacedByTitle(error: string): string | null {
  const prefix = "Replaced by ";
  return error.startsWith(prefix) ? error.slice(prefix.length) : null;
}

function undoDownloadFlash(
  snapshot: UndoDownloadPayload,
  clientConfirmed: boolean | undefined,
  replacedBy: string | null,
): Flash {
  const title = snapshot.releaseTitle;
  if (snapshot.action === "removed") {
    return {
      type: "success",
      message: `${title} restored to the queue.`,
    };
  }
  if (snapshot.action === "paused") {
    if (snapshot.previousStatus === "paused") {
      return {
        type: "info",
        message: `${title} was already paused; it stays paused in Cevarr.`,
      };
    }
    if (clientConfirmed !== true) {
      return {
        type: "info",
        message: `${title} marked ${snapshot.previousStatus} in Cevarr, but the client may still be paused. Check the torrent in your download client.`,
      };
    }
    return { type: "success", message: `${title} resumed (was paused).` };
  }
  if (snapshot.action === "resumed") {
    if (snapshot.previousStatus !== "paused") {
      return {
        type: "info",
        message: `${title} marked ${snapshot.previousStatus} in Cevarr.`,
      };
    }
    if (clientConfirmed !== true) {
      return {
        type: "info",
        message: `${title} marked paused in Cevarr, but the client may still be downloading. Check the torrent in your download client.`,
      };
    }
    return { type: "success", message: `${title} paused again.` };
  }
  if (snapshot.action === "retried" && replacedBy !== null) {
    return {
      type: "info",
      message: `${title} restored to ${snapshot.previousStatus} in Cevarr. The replacement release (${replacedBy}) was not removed — check your download client and remove it there if you don't want it.`,
    };
  }
  return {
    type: "success",
    message: `${title} returned to ${snapshot.previousStatus}.`,
  };
}

/** Why a removed download stays removed. */
function undoRefusedFlash(
  snapshot: UndoDownloadPayload,
  result: Exclude<RestoreResult, "restored">,
): Flash {
  const title = snapshot.releaseTitle;
  if (result === "taken") {
    return { type: "info", message: `${title} is already in the queue again.` };
  }
  if (result === "missing") {
    return {
      type: "error",
      message: `${title} stays removed: its torrent is no longer in the download client. Search for the release to download it again.`,
    };
  }
  return {
    type: "error",
    message: `${title} stays removed: the download client did not take the torrent back. Check that it is reachable, then try again.`,
    action: {
      href: `/undo/${registerSnapshot(snapshot)}`,
      label: "Try again",
      method: "post",
    },
  };
}

/**
 * Replay a pause/resume inverse on the download client, mirroring the
 * forward routes: login then pause/resumeTorrent, logging and continuing
 * locally on failure. Returns true only when the client confirmed.
 */
async function replayDownloadClientAction(
  deps: UndoRoutesDeps,
  input: {
    readonly downloadId: number;
    readonly clientId: string;
    readonly downloadClientId: number;
    readonly action: "pause" | "resume";
  },
): Promise<boolean> {
  if (deps.downloadsService === undefined) {
    return false;
  }
  try {
    const adapter = deps.downloadsService.clientAdapter(input.downloadClientId);
    await adapter.login();
    await (input.action === "pause"
      ? adapter.pauseTorrent(input.clientId)
      : adapter.resumeTorrent(input.clientId));
    return true;
  } catch (error) {
    deps.logger.error("undo download client sync failed", {
      downloadId: input.downloadId,
      action: input.action,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function restoreAlbum(db: Database, itemId: number, album: UndoAlbumSnapshot): void {
  const music = createMusicRepository(db);
  music.saveAlbum(itemId, album);
  music.saveEditionYears(itemId, album.editionYears);
  if (album.editionId !== null) {
    music.saveEdition(
      itemId,
      { id: album.editionId, tracks: [...album.tracks] },
      { label: album.editionLabel, pinned: album.editionPinned },
    );
  }
  createReleasesRepository(db).setItemQualityProfile(itemId, album.qualityProfileId);
}

export function withUndoRoutes(app: Elysia, deps: UndoRoutesDeps): AnyElysia {
  return app.post("/undo/:token", async ({ params }): Promise<Response> => {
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
        const library = createLibraryRepository(deps.db);
        const { album } = snapshot;
        if (
          album !== undefined &&
          createMusicRepository(deps.db).findArtist(album.artistId) === null
        ) {
          return errorPage(
            deps,
            "Undo unavailable",
            "The artist of this album was removed as well. Add the artist again, then the album.",
            410,
            { href: "/music/add", label: "Add an artist" },
          );
        }
        const restored = library.upsertItem({
          module: snapshot.item.module,
          type: snapshot.item.type,
          title: snapshot.item.title,
          sortTitle: snapshot.item.sortTitle,
          year: snapshot.item.year,
          overview: snapshot.item.overview,
          posterPath: snapshot.item.posterPath,
          provider: snapshot.item.provider,
          providerId: snapshot.item.providerId,
          monitor: snapshot.item.monitor,
          rootFolderId: snapshot.item.rootFolderId,
          folderPath: snapshot.item.folderPath,
          status: snapshot.item.status,
        });
        if (snapshot.module === "movies" && snapshot.movie !== null) {
          library.upsertMovie(restored.id, snapshot.movie);
        }
        if (snapshot.module === "tv" && snapshot.series !== null) {
          library.upsertSeries(restored.id, {
            ...snapshot.series,
            seasons: snapshot.seasons.map((season) => ({
              seasonNumber: season.seasonNumber,
              title: season.title,
              overview: season.overview,
              posterPath: season.posterPath,
              monitored: season.monitored,
              episodes: season.episodes.map((episode) => ({
                episodeNumber: episode.episodeNumber,
                absoluteNumber: episode.absoluteNumber,
                title: episode.title,
                airDate: episode.airDate,
                overview: episode.overview,
                stillPath: episode.stillPath,
                monitored: episode.monitored,
                tvdbSeasonNumber: episode.tvdbSeasonNumber,
                tvdbEpisodeNumber: episode.tvdbEpisodeNumber,
                tvdbEpisodeId: episode.tvdbEpisodeId,
              })),
            })),
          });
        }
        if (album !== undefined) {
          restoreAlbum(deps.db, restored.id, album);
        }
        const backPath = `${libraryFor(snapshot.module).basePath}/${String(restored.id)}`;
        return redirectWithFlash(backPath, {
          type: "success",
          message: `Restored "${snapshot.item.title}".`,
        });
      }
      case "indexer": {
        const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
        registry.add({
          name: snapshot.indexer.name,
          url: snapshot.indexer.url,
          apiKey: snapshot.indexer.apiKey,
          enabled: snapshot.indexer.enabled,
          priority: snapshot.indexer.priority,
          mediaScope: snapshot.indexer.mediaScope,
          rateLimitMs: snapshot.indexer.rateLimitMs,
        });
        return redirectWithFlash("/settings?section=indexers", {
          type: "success",
          message: `Indexer "${snapshot.indexer.name}" restored.`,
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
        return redirectWithFlash("/settings?section=download-clients", {
          type: "success",
          message: `Download client "${snapshot.client.name}" restored.`,
        });
      }
      case "qualityProfile": {
        const repository = createReleasesRepository(deps.db);
        repository.createQualityProfile({
          name: snapshot.profile.name,
          mediaType: snapshot.profile.mediaType,
          qualities: snapshot.profile.qualities,
          cutoff: snapshot.profile.cutoff,
          codecPreference: snapshot.profile.codecPreference,
          hdrPreference: snapshot.profile.hdrPreference,
          languages: snapshot.profile.languages,
          qualityDelays: snapshot.profile.qualityDelays,
        });
        return redirectWithFlash("/settings?section=quality-profiles", {
          type: "success",
          message: `Quality profile "${snapshot.profile.name}" restored.`,
        });
      }
      case "customFormat": {
        const repository = createReleasesRepository(deps.db);
        repository.createCustomFormat({
          name: snapshot.format.name,
          conditions: snapshot.format.conditions,
        });
        return redirectWithFlash("/settings?section=custom-formats", {
          type: "success",
          message: `Custom format "${snapshot.format.name}" restored.`,
        });
      }
      case "rootFolder": {
        const library = createLibraryRepository(deps.db);
        library.addRootFolder(snapshot.folder.module, snapshot.folder.path);
        return redirectWithFlash("/settings?section=root-folders", {
          type: "success",
          message: `Root folder "${snapshot.folder.path}" restored.`,
        });
      }
      case "monitor": {
        const library = createLibraryRepository(deps.db);
        for (const [itemId, monitored] of snapshot.previous) {
          library.updateItemMonitor(itemId, monitored);
        }
        const path = snapshot.module === "both" ? "/" : libraryFor(snapshot.module).basePath;
        return redirectWithFlash(path, {
          type: "success",
          message: "Monitoring restored.",
        });
      }
      case "blocklist": {
        const repository = createReleasesRepository(deps.db);
        for (const entry of snapshot.entries) {
          repository.addToBlocklist({
            itemId: entry.itemId,
            releaseTitle: entry.releaseTitle,
            indexerId: entry.indexerId,
            reason: entry.reason,
          });
        }
        return redirectWithFlash("/settings?section=blocklist", {
          type: "success",
          message:
            snapshot.entries.length === 1
              ? `Blocklist entry "${snapshot.entries[0]?.releaseTitle ?? ""}" restored.`
              : `Restored ${snapshot.entries.length} blocklist entr${snapshot.entries.length === 1 ? "y" : "ies"}.`,
        });
      }
      case "download": {
        const repository = createDownloadRepository(deps.db);
        const existing = repository.findDownload(snapshot.downloadId);
        if (existing === null) {
          return errorPage(deps, "Undo unavailable", "That download no longer exists.", 410, {
            href: "/queue",
            label: "Back to queue",
          });
        }
        if (snapshot.action === "removed" && deps.downloadsService !== undefined) {
          const result = await deps.downloadsService.restore(snapshot.downloadId, {
            status: snapshot.previousStatus,
            torrent: snapshot.torrent ?? null,
          });
          return redirectWithFlash(
            "/queue",
            result === "restored"
              ? undoDownloadFlash(snapshot, undefined, null)
              : undoRefusedFlash(snapshot, result),
          );
        }
        let clientConfirmed: boolean | undefined;
        if (snapshot.action === "paused" && snapshot.previousStatus !== "paused") {
          clientConfirmed = await replayDownloadClientAction(deps, {
            downloadId: snapshot.downloadId,
            clientId: existing.clientId,
            downloadClientId: existing.downloadClientId,
            action: "resume",
          });
        } else if (
          snapshot.action === "resumed" &&
          snapshot.previousStatus === "paused" &&
          existing.status !== "paused"
        ) {
          clientConfirmed = await replayDownloadClientAction(deps, {
            downloadId: snapshot.downloadId,
            clientId: existing.clientId,
            downloadClientId: existing.downloadClientId,
            action: "pause",
          });
        }
        const replacedBy = snapshot.action === "retried" ? replacedByTitle(existing.error) : null;
        const updated = repository.updateDownload(snapshot.downloadId, {
          status: snapshot.previousStatus,
          ...(replacedBy === null ? {} : { error: "" }),
        });
        if (updated === null) {
          return errorPage(deps, "Undo unavailable", "That download no longer exists.", 410, {
            href: "/queue",
            label: "Back to queue",
          });
        }
        return redirectWithFlash(
          "/queue",
          undoDownloadFlash(snapshot, clientConfirmed, replacedBy),
        );
      }
      default: {
        return errorPage(deps, "Undo unavailable", "This undo link has expired.", 410);
      }
    }
  });
}
