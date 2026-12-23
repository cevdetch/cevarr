/* eslint-disable import/max-dependencies -- download service composes client, import and retry */
import type { Database } from "bun:sqlite";
import { rmdirSync, unlinkSync } from "node:fs";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import {
  type DownloadClientRow,
  type DownloadRepository,
  type DownloadRow,
  IMPORT_WAITS,
  RETRY_REFUSED_REASON,
} from "./types";
import type { ImportPipeline } from "../import/service";
import type { IndexerRegistry } from "../indexers/registry";
import type { LibraryRepository } from "../library/repository";
import type { ReleasesRepository } from "../releases/repository";
import { type GrabDecision, hasOtherDownloadInFlight } from "../releases/grab-decision";
import {
  createQbittorrentAdapter,
  infoHashFromLink,
  type RemovedTorrent,
  type TorrentInfo,
  TorrentRejectedError,
} from "./qbittorrent";
import { AlreadyGrabbedError } from "./already-grabbed-error";
import { findNextRelease } from "./retry";
import { isLibraryModule } from "../libraries";

export interface RetryResult {
  readonly grabbed: boolean;
  readonly releaseTitle: string | null;
  readonly reason: string | null;
}

/** A download row that is in flight or imported, so its release is not added again. */
function isTaken(row: { readonly status: string } | null): boolean {
  return row !== null && row.status !== "deleted" && row.status !== "failed";
}

/** Whether two grabs of one item concern the same target; no episode covers all. */
function sharesTarget(left: number | null, right: number | null): boolean {
  return left === null || right === null || left === right;
}

/** An automatic grab of a target that another grab is working on. */
export class GrabReservedError extends Error {
  public constructor() {
    super("Another grab of this target is in progress.");
    this.name = "GrabReservedError";
  }
}

/**
 * "taken": the release was grabbed again meanwhile. "missing": there is
 * nothing to add the torrent from. "failed": the client did not take it back.
 */
export type RestoreResult = "restored" | "taken" | "missing" | "failed";

export interface DownloadService {
  readonly grab: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
    readonly episodeId?: number | null;
    /** Set by automatic searches, which never grab a target another grab holds. */
    readonly automatic?: boolean;
  }) => Promise<void>;
  readonly retryDownload: (downloadId: number) => Promise<RetryResult>;
  readonly failDownload: (downloadId: number, reason: string) => void;
  readonly pause: (downloadId: number) => Promise<void>;
  readonly resume: (downloadId: number) => Promise<void>;
  readonly delete: (downloadId: number, deleteFiles: boolean) => Promise<void>;
  /** Removes the download, keeps its files, and returns what `restore` needs. */
  readonly remove: (downloadId: number) => Promise<RemovedTorrent | null>;
  readonly restore: (
    downloadId: number,
    options: { readonly status: string; readonly torrent: RemovedTorrent | null },
  ) => Promise<RestoreResult>;
  /**
   * Remove every torrent belonging to an item from its download client.
   * With deleteFiles=true qBittorrent also deletes the torrent's files;
   * the item-delete flow calls this before unlinking library hardlinks.
   */
  readonly deleteForItem: (itemId: number, deleteFiles: boolean) => Promise<void>;
  readonly poll: () => Promise<void>;
  /**
   * Build a logged-in download client adapter for the given client row id.
   * Centralizes client creation so routes and the service share one path.
   */
  readonly clientAdapter: (downloadClientId: number) => ReturnType<typeof createQbittorrentAdapter>;
}

interface DownloadServiceOptions {
  readonly db: Database;
  readonly downloads: DownloadRepository;
  readonly library: LibraryRepository;
  readonly releases: ReleasesRepository;
  readonly indexers?: IndexerRegistry;
  readonly grabDecision?: GrabDecision;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly importPipeline?: ImportPipeline;
}

const FAILED_TORRENT_STATES = new Set(["error", "missingFiles"]);
const COMPLETE_TORRENT_STATES = new Set([
  "uploading",
  "stalledUP",
  "queuedUP",
  "pausedUP",
  "stoppedUP",
  "forcedUP",
  "completed",
]);

/** How long a running download may go without progress before it is marked failed. */
const STALLED_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const TRANSITIONAL_TORRENT_STATES = new Set(["moving", "checkingUP", "checkingResumeData"]);
const PAUSED_TORRENT_STATES = new Set(["pausedDL", "stoppedDL"]);

/** Statuses of a download that the client has to have. */
const NEEDS_TORRENT = new Set(["grabbed", "downloading", "paused", "completed"]);

function mapRemotePath(mappings: DownloadClientRow["pathMapping"], remotePath: string): string {
  let best: { readonly remote: string; readonly local: string } | null = null;
  for (const mapping of mappings) {
    const remote = mapping.remote.replace(/\/+$/u, "");
    const local = mapping.local.replace(/\/+$/u, "");
    if (remote === "" || local === "") {
      continue;
    }
    if (
      (remotePath === remote || remotePath.startsWith(`${remote}/`)) &&
      (best === null || remote.length > best.remote.length)
    ) {
      best = { remote, local };
    }
  }
  if (best === null) {
    return remotePath;
  }
  return `${best.local}${remotePath.slice(best.remote.length)}`;
}

/**
 * Where a torrent's own files are, as Cevarr sees them. Null when the torrent
 * has no file or folder of its own (its files sit loose in the save path):
 * importing from there would pick up other downloads.
 */
function torrentSourcePath(
  pathMapping: DownloadClientRow["pathMapping"],
  torrent: TorrentInfo,
): string | null {
  const root = torrent.savePath.replace(/\/+$/u, "");
  const reported = torrent.contentPath.replace(/\/+$/u, "");
  if (reported !== "") {
    return reported === root ? null : mapRemotePath(pathMapping, reported);
  }
  const name = torrent.name.trim();
  return name === "" ? null : mapRemotePath(pathMapping, `${root}/${name}`);
}

/** The path offered for a manual import: the torrent's own files, else its save path. */
function displayedSavePath(
  pathMapping: DownloadClientRow["pathMapping"],
  torrent: TorrentInfo,
): string {
  return (
    torrentSourcePath(pathMapping, torrent) ??
    mapRemotePath(pathMapping, torrent.savePath).replace(/\/+$/u, "")
  );
}

function pruneEmptyParents(filePath: string, client: DownloadClientRow): void {
  // Walk up from the file's directory, removing empty dirs, but never
  // above the client's mapped download root(s).
  const roots = new Set<string>();
  for (const mapping of client.pathMapping) {
    const local = mapping.local.replace(/\/+$/u, "");
    if (local !== "") {
      roots.add(local);
    }
  }
  if (roots.size === 0) {
    roots.add("/downloads");
  }
  let dir = filePath.slice(0, filePath.lastIndexOf("/"));
  while (dir !== "" && !roots.has(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
}

function categoryFor(client: DownloadClientRow, module: string): string {
  const mapped = client.categoryMap.find((entry) => entry.module === module)?.category ?? "";
  const category = mapped.trim();
  return category === "" ? module : category;
}

export function createDownloadService(options: DownloadServiceOptions): DownloadService {
  const { downloads, library, releases, indexers, grabDecision, settings, logger, importPipeline } =
    options;
  const importFailures = new Map<number, string>();
  /** Last observed progress of each running download, and when it last moved. */
  const lastProgress = new Map<number, { readonly progress: number; readonly at: number }>();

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

  function resolveClient(): DownloadClientRow {
    const configured = settings.get("downloads.defaultClient")?.trim() ?? "";
    if (configured !== "") {
      const id = Number(configured);
      const row = Number.isInteger(id) ? downloads.findDownloadClient(id) : null;
      if (row !== null && row.enabled) {
        return row;
      }
    }
    const first = downloads.listDownloadClients().find((client) => client.enabled);
    if (first === undefined) {
      throw new Error(
        "No download client configured. Add qBittorrent in Settings → Download clients.",
      );
    }
    return first;
  }

  async function send(input: Parameters<DownloadService["grab"]>[0]): Promise<void> {
    const { itemId, releaseTitle, link, indexerId = null, episodeId = null } = input;
    const item = library.findItemById(itemId);
    if (item === null || !isLibraryModule(item.module)) {
      return;
    }
    if (link.trim() === "") {
      throw new Error("The selected release has no download link.");
    }

    const clientRow = resolveClient();
    const adapter = createQbittorrentAdapter({
      baseUrl: clientRow.baseUrl,
      username: clientRow.username,
      password: clientRow.password,
    });
    const category = categoryFor(clientRow, item.module);
    // Ensure the qBittorrent category exists with its own save folder
    // (<remoteRoot>/<category>) so downloads land per-module. The remote
    // root comes from the first path mapping; default shared mount is
    // /downloads. Best-effort: a client that rejects category creation
    // still gets the torrent with the default save path.
    const remoteRoot = (clientRow.pathMapping[0]?.remote ?? "/downloads").replace(/\/+$/u, "");
    try {
      await adapter.ensureCategory({
        category,
        savePath: `${remoteRoot}/${category}`,
      });
    } catch {
      // Fall through: addTorrent still works with the default save path.
    }

    // Checked before the client is asked, so a duplicate never reaches it.
    const hash = infoHashFromLink(link);
    if (
      (hash !== null && isTaken(downloads.findDownloadByClientId(hash))) ||
      downloads
        .listDownloadsByItem(itemId)
        .some((row) => row.releaseTitle === releaseTitle && isTaken(row))
    ) {
      throw new AlreadyGrabbedError();
    }

    let clientHash: string;
    try {
      clientHash = await adapter.addTorrent({
        urls: link,
        category,
        savePath: null,
        expectedName: releaseTitle,
      });
    } catch (error) {
      const message = `Failed to send to download client: ${error instanceof Error ? error.message : "unknown error"}.`;
      const Failure = error instanceof TorrentRejectedError ? TorrentRejectedError : Error;
      throw new Failure(message, { cause: error });
    }
    if (clientHash === "") {
      throw new Error("The download client did not report a torrent hash.");
    }

    if (isTaken(downloads.findDownloadByClientId(clientHash))) {
      throw new AlreadyGrabbedError();
    }

    downloads.createDownload({
      itemId,
      episodeId,
      indexerId,
      downloadClientId: clientRow.id,
      releaseTitle,
      clientId: clientHash,
      category,
      status: "grabbed",
      size: 0,
      savePath: "",
    });

    downloads.createHistory({
      itemId,
      episodeId,
      eventType: "grab",
      data: { clientId: clientHash, title: releaseTitle, category },
    });

    library.updateItemStatus(itemId, "downloading");
  }

  /** Grabs under way. */
  const reserved = new Set<{ readonly itemId: number; readonly episodeId: number | null }>();

  function isReserved(itemId: number, episodeId: number | null): boolean {
    return [...reserved].some(
      (held) => held.itemId === itemId && sharesTarget(held.episodeId, episodeId),
    );
  }

  async function grab(input: Parameters<DownloadService["grab"]>[0]): Promise<void> {
    const { itemId, episodeId = null } = input;
    if (input.automatic === true && isReserved(itemId, episodeId)) {
      throw new GrabReservedError();
    }
    const entry = { itemId, episodeId };
    reserved.add(entry);
    try {
      await send(input);
    } finally {
      reserved.delete(entry);
    }
  }

  async function retryDownload(downloadId: number): Promise<RetryResult> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      throw new Error("Download not found.");
    }

    /** A refusal when the target is being downloaded elsewhere, else null. */
    const refusal = (): RetryResult | null =>
      (download.itemId !== null && isReserved(download.itemId, download.episodeId ?? null)) ||
      hasOtherDownloadInFlight({ library, downloads }, download)
        ? { grabbed: false, releaseTitle: null, reason: RETRY_REFUSED_REASON }
        : null;
    const refused = refusal();
    if (refused !== null) {
      return refused;
    }

    // Checked again: a search gives other grabs time to start.
    const reset = (reason: string | null): RetryResult => {
      const busy = refusal();
      if (busy !== null) {
        return busy;
      }
      downloads.updateDownload(downloadId, {
        status: "grabbed",
        error: "",
        attempts: (download.attempts ?? 0) + 1,
        completedAt: null,
      });
      return { grabbed: false, releaseTitle: null, reason };
    };

    const { itemId } = download;
    if (itemId === null || indexers === undefined || grabDecision === undefined) {
      return reset(null);
    }
    const item = library.findItemById(itemId);
    if (item === null) {
      return reset(null);
    }

    const activeTitles = new Set(
      downloads
        .listDownloads({ itemId })
        .filter(
          (row) => row.id !== downloadId && row.status !== "deleted" && row.status !== "failed",
        )
        .map((row) => row.releaseTitle),
    );

    let next;
    try {
      next = await findNextRelease({
        indexers,
        grabDecision,
        item,
        currentTitle: download.releaseTitle,
        excludeTitles: activeTitles,
      });
    } catch (error) {
      logger.error("retry search failed", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return reset("Search failed; retrying the same release.");
    }

    if (next === null) {
      return reset("No better release found; retrying the same release.");
    }

    const busy = refusal();
    if (busy !== null) {
      return busy;
    }

    try {
      await grab({
        itemId,
        releaseTitle: next.title,
        link: next.link,
        indexerId: next.indexerId,
        episodeId: download.episodeId,
      });
    } catch (error) {
      logger.error("retry grab failed", {
        downloadId,
        title: next.title,
        error: error instanceof Error ? error.message : String(error),
      });
      return reset("The replacement release could not be grabbed; retrying the same release.");
    }

    downloads.updateDownload(downloadId, {
      status: "deleted",
      error: `Replaced by ${next.title}`,
      completedAt: null,
    });
    downloads.createHistory({
      itemId,
      episodeId: download.episodeId ?? null,
      eventType: "retry",
      data: { previous: download.releaseTitle, next: next.title },
    });
    return { grabbed: true, releaseTitle: next.title, reason: null };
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

    const item = itemId === null ? null : library.findItemById(itemId);
    if (item !== null) {
      // The item may still have files or another download in flight.
      library.updateItemStatus(item.id, library.deriveItemStatus(item.id, item.module, item.type));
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

  async function remove(downloadId: number): Promise<RemovedTorrent | null> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return null;
    }
    let torrent: RemovedTorrent | null = null;
    try {
      torrent = await clientAdapter(download.downloadClientId).captureTorrent(download.clientId);
    } catch (error) {
      logger.warn("removed torrent could not be kept for undo", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await del(downloadId, false);
    return torrent;
  }

  async function restore(
    downloadId: number,
    { status, torrent }: { readonly status: string; readonly torrent: RemovedTorrent | null },
  ): Promise<RestoreResult> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return "missing";
    }
    const newest = downloads.findDownloadByClientId(download.clientId);
    if (newest !== null && newest.id !== downloadId && isTaken(newest)) {
      return "taken";
    }
    // The poller fails a running download whose torrent the client does not list.
    if (torrent !== null || NEEDS_TORRENT.has(status)) {
      try {
        const adapter = clientAdapter(download.downloadClientId);
        const torrents = await adapter.listTorrents();
        const wanted = download.clientId.toLowerCase();
        const listed = torrents.some((entry) => entry.hash.toLowerCase() === wanted);
        if (!listed && torrent === null) {
          return "missing";
        }
        if (!listed && torrent !== null) {
          await adapter.restoreTorrent(torrent, status === "paused");
        }
      } catch (error) {
        logger.error("removed torrent could not be added again", {
          downloadId,
          error: error instanceof Error ? error.message : String(error),
        });
        // Nothing was taken out of a client that could not be asked at the removal either.
        if (torrent !== null) {
          return "failed";
        }
      }
    }
    lastProgress.delete(downloadId);
    downloads.updateDownload(downloadId, { status });
    return "restored";
  }

  async function deleteForItem(itemId: number, deleteFiles: boolean): Promise<void> {
    await Promise.all(
      downloads
        .listDownloadsByItem(itemId)
        .filter((download) => download.status !== "deleted")
        .map(async (download) => {
          await del(download.id, deleteFiles);
        }),
    );
  }

  async function cleanupImportedTorrent(
    download: DownloadRow,
    client: DownloadClientRow,
    sourceFiles: readonly string[],
  ): Promise<void> {
    // The library now owns the files (hardlink or copy). Unlinking the
    // torrent's sources just drops those links; the inode survives via the
    // library hardlink. Then tell qBittorrent to forget the torrent
    // (without touching files — they are already gone) and prune the empty
    // release folder(s) the torrent left behind.
    for (const sourceFile of sourceFiles) {
      try {
        unlinkSync(sourceFile);
      } catch {
        // Already gone (e.g. move mode); nothing to clean.
      }
    }
    try {
      const adapter = clientAdapter(download.downloadClientId);
      await adapter.login();
      await adapter.deleteTorrent(download.clientId, false);
    } catch (error) {
      logger.warn("remove torrent after import failed", {
        downloadId: download.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    for (const sourceFile of sourceFiles) {
      pruneEmptyParents(sourceFile, client);
    }
  }

  async function autoImport(
    download: DownloadRow,
    torrent: TorrentInfo,
    client: DownloadClientRow,
  ): Promise<void> {
    if (importPipeline === undefined || settings.get("downloads.autoImport") === "false") {
      return;
    }
    const sourcePath = torrentSourcePath(client.pathMapping, torrent);
    try {
      if (sourcePath === null) {
        throw new Error("The torrent has no folder of its own; import it manually");
      }
      const result = await importPipeline.importDownload(download.id, { sourcePath });
      importFailures.delete(download.id);
      if (download.error.startsWith(IMPORT_WAITS)) {
        downloads.updateDownload(download.id, { error: "" });
      }
      if (settings.get("imports.removeTorrentAfterImport") === "true") {
        const placed = new Set(result.files.map((file) => file.path));
        await cleanupImportedTorrent(
          download,
          client,
          // A release already named like the library file is that file.
          result.sourceFiles.filter((sourceFile) => !placed.has(sourceFile)),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (importFailures.get(download.id) !== message) {
        importFailures.set(download.id, message);
        if (message.startsWith(IMPORT_WAITS)) {
          downloads.updateDownload(download.id, { error: message });
        }
        logger.warn("auto import failed", {
          downloadId: download.id,
          sourcePath,
          error: message,
        });
      }
    }
  }

  async function pollClient(client: DownloadClientRow): Promise<void> {
    try {
      const adapter = createQbittorrentAdapter({
        baseUrl: client.baseUrl,
        username: client.username,
        password: client.password,
      });
      await adapter.login();
      const torrents = await adapter.listTorrents();
      const seenHashes = new Set(torrents.map((torrent) => torrent.hash.toLowerCase()));
      const completed: { readonly downloadId: number; readonly torrent: TorrentInfo }[] = [];
      for (const torrent of torrents) {
        const download = downloads.findDownloadByClientId(torrent.hash);
        if (download === null) {
          continue;
        }
        if (download.status === "imported" || download.status === "deleted") {
          continue;
        }
        if (FAILED_TORRENT_STATES.has(torrent.state)) {
          if (download.status !== "failed") {
            failDownload(download.id, `qBittorrent state: ${torrent.state}`);
          }
          lastProgress.delete(download.id);
          continue;
        }
        const complete =
          COMPLETE_TORRENT_STATES.has(torrent.state) ||
          (torrent.progress >= 1 && !TRANSITIONAL_TORRENT_STATES.has(torrent.state));
        if (complete) {
          const updated = downloads.updateDownload(download.id, {
            status: "completed",
            progress: 1,
            completedAt: new Date().toISOString(),
            savePath: displayedSavePath(client.pathMapping, torrent),
          });
          if (updated !== null) {
            completed.push({ downloadId: updated.id, torrent });
          }
          lastProgress.delete(download.id);
          continue;
        }

        // A failed row stays failed until it completes or the admin retries it.
        if (download.status === "failed") {
          continue;
        }

        const previous = lastProgress.get(download.id);
        if (
          previous === undefined ||
          previous.progress !== torrent.progress ||
          PAUSED_TORRENT_STATES.has(torrent.state)
        ) {
          lastProgress.set(download.id, { progress: torrent.progress, at: Date.now() });
        } else if (Date.now() - previous.at >= STALLED_TIMEOUT_MS) {
          const minutes = Math.round((Date.now() - previous.at) / 60_000);
          failDownload(download.id, `Stalled download timeout (${String(minutes)}min)`);
          lastProgress.delete(download.id);
          continue;
        }
        if (!TRANSITIONAL_TORRENT_STATES.has(torrent.state)) {
          downloads.updateDownload(download.id, {
            status: PAUSED_TORRENT_STATES.has(torrent.state) ? "paused" : "downloading",
            progress: Math.round(torrent.progress * 100) / 100,
            savePath: displayedSavePath(client.pathMapping, torrent),
          });
        }
      }
      // Torrent deleted outside Cevarr (e.g. removed in qBittorrent): its hash
      // no longer appears in the client list. Fail it so the item stops
      // showing as downloading instead of stuck forever.
      for (const download of downloads.listDownloads({})) {
        if (download.downloadClientId !== client.id) {
          continue;
        }
        if (!["grabbed", "downloading", "completed", "paused"].includes(download.status)) {
          continue;
        }
        if (seenHashes.has(download.clientId.toLowerCase())) {
          continue;
        }
        // Allow a grace period for freshly grabbed torrents the client is
        // still registering after the add call.
        const grabbedAt = new Date(download.grabbedAt).getTime();
        if (!Number.isNaN(grabbedAt) && Date.now() - grabbedAt < 90_000) {
          continue;
        }
        failDownload(download.id, "Torrent no longer present in download client");
      }
      // Last, because a copy can take minutes: the torrent list above is out of
      // date by then, and a release grabbed meanwhile would look missing.
      for (const { downloadId, torrent } of completed) {
        const download = downloads.findDownload(downloadId);
        if (download?.status === "completed") {
          // eslint-disable-next-line eslint/no-await-in-loop -- sequential per-client imports avoid double-import races
          await autoImport(download, torrent, client);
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

  return {
    grab,
    retryDownload,
    failDownload,
    pause,
    resume,
    delete: del,
    remove,
    restore,
    deleteForItem,
    poll,
    clientAdapter,
  };
}
