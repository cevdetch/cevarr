/* eslint-disable import/max-dependencies -- download service composes client, import and retry */
import type { Database } from "bun:sqlite";
import { rmdirSync, rmSync, unlinkSync } from "node:fs";
import { readCoreSettings } from "../core-settings";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { IMPORT_WAITS, missingClientReason, RETRY_REFUSED_REASON } from "./types";
import type { DownloadClientRow, DownloadRepository, DownloadRow } from "./types";
import type { ImportPipeline, ImportResult } from "../import/service";
import type { IndexerRegistry } from "../indexers/registry";
import type { IndexerProtocol } from "../indexers/types";
import { clientProtocol } from "./client-protocol";
import type { LibraryRepository } from "../library/repository";
import type { ReleasesRepository } from "../releases/repository";
import type { GrabDecision } from "../releases/grab-decision";
import { hasOtherDownloadInFlight } from "../releases/wanted";
import type { MissingTarget } from "../releases/wanted";
import { createClientHealth } from "./client-health";
import type { SilentClient } from "./client-health";
import { badReleaseReason, createStallClock, stalledReason } from "./stall-clock";
import { createTimeLeft } from "./time-left";
import type { TimeLeft } from "./time-left";
import { areWithin, importedFiles, libraryUses, rememberImportedFiles } from "./imported-files";
import { clientRevision } from "./repository";
import type { ClientItem, DownloadClient, RemovedTorrent } from "./client";
import { createClientAdapter } from "./client-adapters";
import { infoHashFromLink } from "./info-hash";
import { ReleaseRejectedError } from "./release-rejected-error";
import { ConfirmableImportError } from "../import/audio/confirmable-import-error";
import { BetterFilesError, keptFilesOnDisk } from "../import/worse-files";
import { AlreadyGrabbedError } from "./already-grabbed-error";
import { checkQueueFirst, handOverProblem } from "./hand-over";
import { NoDownloadLinkError } from "./no-download-link-error";
import { TorrentUnmatchedError } from "./torrent-unmatched-error";
import { isHeld, lostImportOf } from "./lost-import";
import type { ReleaseOfItem } from "./lost-import";
import { keptNote, NEEDS_TORRENT, undoRefusal } from "./undo-rule";
import { recordBlockedImport } from "./blocked-import";
import { clearImportedJob, retriedJob } from "./usenet-jobs";
import { findNextRelease } from "./retry";
import { isLibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";

/** Why a retry could not go ahead. The download is left as it was. */
export type RetryFailure =
  | "changed"
  | "noClient"
  | "unreachable"
  | "rejected"
  | "queued"
  | "unconfirmed"
  | "search"
  | "none";

/** Why a retry has no other release: none was found, the search failed, or there is no item. */
export type RetryMiss = "none" | "search" | "unsearched";

export interface RetryResult {
  readonly grabbed: boolean;
  readonly releaseTitle: string | null;
  /** With a failure, the cause and the next step. */
  readonly reason: string | null;
  readonly failure?: RetryFailure;
  /** Set when the same torrent is watched again. */
  readonly watched?: RetryMiss;
  /** Set when the row changed during a grab and was left as it was found. */
  readonly note?: string;
}

function failedRetry(failure: RetryFailure, reason: string): RetryResult {
  return { grabbed: false, releaseTitle: null, reason, failure };
}

const RETRY_UNREACHABLE =
  "the download client could not be reached or refused the login. Check it in Settings → Download clients, then try again.";

const RETRY_GONE: Readonly<Record<RetryMiss, RetryResult>> = {
  none: failedRetry(
    "none",
    "no replacement release was found, and the download is no longer in the client. Try Manual search on the item page, or try again later.",
  ),
  search: failedRetry(
    "search",
    "the search failed, and the download is no longer in the client. Check Settings → Indexers, then try again.",
  ),
  unsearched: failedRetry("none", "the download is no longer in the client, and there is no item to search for."),
};

/**
 * Whether a release is already in the queue or in the library, by its torrent or
 * its name. One whose files were deleted since is neither. Another version of the
 * item cannot take it as well: the client has a torrent only once, and the same
 * files a second time would add nothing.
 */
export function isAlreadyGrabbed(
  downloads: Pick<DownloadRepository, "findDownloadByClientId" | "listDownloadsByItem" | "lostImports">,
  { itemId, releaseTitle, link }: ReleaseOfItem,
): boolean {
  const hash = infoHashFromLink(link);
  return (
    (hash !== null && isHeld(downloads, downloads.findDownloadByClientId(hash))) ||
    downloads.listDownloadsByItem(itemId).some((row) => row.releaseTitle === releaseTitle && isHeld(downloads, row))
  );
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
 * Whether the download client took a change. Unreachable: nothing was changed in
 * it. Disabled: it was not asked.
 */
export type ClientOutcome = "done" | "unreachable" | "disabled";

/** A finished download waits for its import, and one that left the queue is not in it. */
export function canBeRemoved(status: string): boolean {
  return status !== "completed" && status !== "imported" && status !== "deleted";
}

export interface RemovedDownload {
  /** What `restore` needs to add the torrent again. */
  readonly torrent: RemovedTorrent | null;
  /** The client could not be asked, so it still has the torrent. */
  readonly stillInClient: boolean;
  /** It was not asked because it is disabled. */
  readonly disabled?: boolean;
  /** The client cannot take it back, so there is no undo. */
  readonly final?: boolean;
}

/** A change the admin made to a download, with what it takes to undo it. */
export interface DownloadChange {
  readonly downloadId: number;
  readonly action: "removed" | "paused" | "resumed" | "retried";
  /** The status before the change. */
  readonly previousStatus: string;
  /** The torrent a removal took out of the client. */
  readonly torrent?: RemovedTorrent | null;
  /** The release a retry grabbed in place of this one. */
  readonly replacedBy?: string | null;
  /** The error a retry may have cleared. */
  readonly previousError?: string;
}

/**
 * "disabled": the download client is disabled, so nothing was undone.
 * "taken": the release was grabbed again meanwhile. "missing": there is
 * nothing to add the torrent from. "failed": the client did not take the
 * change, so nothing was undone. "changed": the download was imported or
 * removed meanwhile. "gone": Cevarr no longer has the download.
 */
export type RestoreResult = "restored" | "taken" | "missing" | "failed" | "changed" | "disabled" | "gone";

export interface TorrentPeers {
  readonly numSeeders: number;
  readonly numPeers: number;
}

export interface DeletedDownloadOutcome {
  readonly downloadId: number;
  readonly releaseTitle: string;
  readonly outcome: ClientOutcome;
}

export interface DownloadService {
  readonly grab: (options: {
    readonly itemId: number;
    readonly releaseTitle: string;
    readonly link: string;
    readonly indexerId?: number | null;
    readonly episodeId?: number | null;
    /** The version of the item it is for; the item's own without one. */
    readonly versionId?: number | null;
    /** Set by automatic searches, which never grab a target another grab holds. */
    readonly automatic?: boolean;
    /** The reason the profile turned the release down, when it is grabbed anyway. */
    readonly against?: string;
    /** The admin was told that a file on disk is better, so its import may replace it. */
    readonly replaceBetter?: boolean;
  }) => Promise<void>;
  readonly retryDownload: (downloadId: number) => Promise<RetryResult>;
  readonly failDownload: (downloadId: number, reason: string) => void;
  readonly pause: (downloadId: number) => Promise<ClientOutcome>;
  readonly resume: (downloadId: number) => Promise<ClientOutcome>;
  /** Takes the download off the queue, even when the client cannot be reached; its files stay. */
  /** Null when it has finished or left the queue, or is being removed already. */
  readonly remove: (downloadId: number) => Promise<RemovedDownload | null>;
  /** Undoes a change. */
  readonly restore: (change: DownloadChange) => Promise<RestoreResult>;
  /**
   * Imports a finished download the admin picked. Its torrent leaves the client
   * under the same setting as after an automatic import.
   */
  readonly importDownload: ImportPipeline["importDownload"];
  /** Imports an existing download folder directly into a library item without creating a queue row. */
  readonly importPath: ImportPipeline["importPath"];
  /**
   * Remove every torrent belonging to an item from its download client.
   * With deleteFiles=true qBittorrent also deletes the torrent's files;
   * the item-delete flow calls this before unlinking library hardlinks.
   * With a version, only the torrents of that one.
   */
  readonly deleteForItem: (itemId: number, deleteFiles: boolean, versionId?: number) => Promise<void>;
  /** Remove the listed downloads (only Cevarr's own rows) and report what each client answered. */
  readonly deleteDownloads: (
    downloadIds: readonly number[],
    deleteFiles: boolean,
  ) => Promise<readonly DeletedDownloadOutcome[]>;
  /** Returns the downloads it removed on its own, for which nothing was searched yet. */
  readonly poll: () => Promise<readonly number[]>;
  /** Seeds and peers by lowercase torrent hash, from the clients that answer. */
  readonly peers: () => Promise<ReadonlyMap<string, TorrentPeers>>;
  /** Enabled clients whose last polls failed. */
  readonly silentClients: () => readonly SilentClient[];
  /** When a client last answered a poll; null when it has not since the start. */
  readonly lastAnswer: (clientId: number) => string | null;
  /** How long a download still took at the last poll; null when its client gave no time. */
  readonly secondsLeft: TimeLeft["of"];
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
  readonly publish?: PublishEvent;
  /** How long a client is waited for, in milliseconds; the defaults suit a real one. */
  readonly timeouts?: {
    readonly request?: number;
    readonly add?: number;
    /** All clients together, when a page asks for seeds and peers. */
    readonly peers?: number;
  };
}

/** A page does not wait longer than this for seeds and peers. */
const PEERS_TIMEOUT_MS = 3000;

/** Another torrent may still need the same files. */
function sharesFiles({ contentPath }: ClientItem, torrents: readonly ClientItem[]): boolean {
  return contentPath !== "" && torrents.filter((one) => one.contentPath === contentPath).length > 1;
}

/** A download that will not finish, so another release has to take its place. */
interface HopelessDownload {
  readonly downloadId: number;
  readonly torrent: ClientItem;
  readonly reason: string;
  /** Only in one of these states is it still hopeless once the client has been asked. */
  readonly while: readonly string[];
}

/** Starts the stored error of a download that waits for something in its client. */
const CLIENT_WAITS = "Waiting: ";

/** The error to store for a download that has not failed; undefined leaves what is there. */
function waitingError(download: DownloadRow, { warning }: ClientItem): string | undefined {
  if (warning !== undefined) {
    return `${CLIENT_WAITS}${warning}`;
  }
  return download.error.startsWith(CLIENT_WAITS) ? "" : undefined;
}

function isUsenet(client: DownloadClientRow | null): boolean {
  return client !== null && clientProtocol(client) === "usenet";
}

export function mapRemotePath(mappings: DownloadClientRow["pathMapping"], remotePath: string): string {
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
export function torrentSourcePath(pathMapping: DownloadClientRow["pathMapping"], torrent: ClientItem): string | null {
  const root = torrent.savePath.replace(/\/+$/u, "");
  const reported = torrent.contentPath.replace(/\/+$/u, "");
  if (reported !== "") {
    return reported === root ? null : mapRemotePath(pathMapping, reported);
  }
  const name = torrent.name.trim();
  return name === "" || root === "" ? null : mapRemotePath(pathMapping, `${root}/${name}`);
}

/** The path offered for a manual import: the torrent's own files, else its save path. */
function displayedSavePath(pathMapping: DownloadClientRow["pathMapping"], torrent: ClientItem): string {
  return torrentSourcePath(pathMapping, torrent) ?? mapRemotePath(pathMapping, torrent.savePath).replace(/\/+$/u, "");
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

export function categoryFor(client: DownloadClientRow, module: string): string {
  const mapped = client.categoryMap.find((entry) => entry.module === module)?.category ?? "";
  const category = mapped.trim();
  return category === "" ? module : category;
}

export function createDownloadService(options: DownloadServiceOptions): DownloadService {
  const { downloads, library, releases, indexers, grabDecision, settings, logger, importPipeline, publish } = options;
  const importFailures = new Map<number, string>();
  const health = createClientHealth((id) => clientRevision(options.db, id));
  const stallClock = createStallClock(options.db);
  const timeLeft = createTimeLeft();

  function adapterFor(client: DownloadClientRow, signal?: AbortSignal): DownloadClient {
    return createClientAdapter(client, {
      timeoutMs: options.timeouts?.request,
      addTimeoutMs: options.timeouts?.add,
      signal,
    });
  }

  function clientAdapter(downloadClientId: number, signal?: AbortSignal): DownloadClient {
    const clientRow = downloads.findDownloadClient(downloadClientId);
    if (clientRow === null) {
      throw new Error(`Download client "${downloadClientId}" not found.`);
    }
    return adapterFor(clientRow, signal);
  }

  /** The default client, or the first enabled one when the default does not take such releases. */
  function resolveClient(protocol: IndexerProtocol): DownloadClientRow {
    const takes = (client: DownloadClientRow): boolean => client.enabled && clientProtocol(client) === protocol;
    const { defaultClientId } = readCoreSettings(settings);
    const chosen = defaultClientId === null ? null : downloads.findDownloadClient(defaultClientId);
    if (chosen !== null && takes(chosen)) {
      return chosen;
    }
    const first = downloads.listDownloadClients().find((client) => takes(client));
    if (first === undefined) {
      throw new Error(
        protocol === "usenet"
          ? "No enabled download client takes usenet releases. Check Settings → Download clients."
          : "No download client configured. Add qBittorrent in Settings → Download clients.",
      );
    }
    return first;
  }

  async function send(input: Parameters<DownloadService["grab"]>[0]): Promise<void> {
    const { itemId, releaseTitle, link, indexerId = null, episodeId = null, versionId = null, against } = input;
    const replaceBetter = input.replaceBetter === true;
    const item = library.findItemById(itemId);
    if (item === null || !isLibraryModule(item.module)) {
      return;
    }
    if (link.trim() === "") {
      throw new NoDownloadLinkError();
    }

    const protocol = indexerId === null ? undefined : indexers?.findById(indexerId)?.protocol;
    const clientRow = resolveClient(protocol ?? "torrent");
    const adapter = adapterFor(clientRow);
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
      // Fall through: adding it still works with the default save path.
    }

    // Checked before the client is asked, so a duplicate never reaches it.
    if (isAlreadyGrabbed(downloads, { itemId, releaseTitle, link })) {
      throw new AlreadyGrabbedError();
    }

    let clientHash: string;
    try {
      clientHash = await adapter.add({
        link,
        category,
        savePath: null,
        expectedName: releaseTitle,
      });
    } catch (error) {
      const message = `Failed to send to download client: ${error instanceof Error ? error.message : "unknown error"}.`;
      const Failure = error instanceof ReleaseRejectedError ? ReleaseRejectedError : Error;
      throw new Failure(message, { cause: error });
    }
    if (clientHash === "") {
      throw new TorrentUnmatchedError("The download client did not report a torrent hash.");
    }

    if (isHeld(downloads, downloads.findDownloadByClientId(clientHash))) {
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
      replaceBetter,
      versionId,
    });

    downloads.createHistory({
      itemId,
      episodeId,
      eventType: "grab",
      data: {
        clientId: clientHash,
        title: releaseTitle,
        category,
        ...(against === undefined ? {} : { against }),
      },
    });

    library.touchItem(itemId);
  }

  /**
   * Imports a release again from the torrent the client still has, when its files
   * were deleted. False when there is none, so it has to be downloaded.
   */
  async function importAgain(input: Parameters<DownloadService["grab"]>[0]): Promise<boolean> {
    const lost = isAlreadyGrabbed(downloads, input) ? null : lostImportOf(downloads, input);
    if (lost === null || downloads.findDownloadClient(lost.downloadClientId)?.enabled !== true) {
      return false;
    }
    let torrents: readonly ClientItem[];
    try {
      const adapter = clientAdapter(lost.downloadClientId);
      await adapter.login();
      torrents = await adapter.list();
    } catch {
      // Adding the torrent fails for the same reason and reports it.
      return false;
    }
    const hash = lost.clientId.toLowerCase();
    if (!torrents.some((torrent) => torrent.id.toLowerCase() === hash && torrent.state !== "failed")) {
      return false;
    }
    // Checked again: another grab may have done the same while the client was asked.
    if (isHeld(downloads, downloads.findDownload(lost.id))) {
      throw new AlreadyGrabbedError();
    }
    // The next poll finds the torrent finished and imports it.
    downloads.updateDownload(lost.id, {
      status: "grabbed",
      error: "",
      completedAt: null,
      importedAt: null,
      versionId: input.versionId ?? null,
    });
    downloads.createHistory({
      itemId: lost.itemId,
      episodeId: lost.episodeId,
      eventType: "grab",
      data: { clientId: lost.clientId, title: lost.releaseTitle, category: lost.category },
    });
    library.touchItem(input.itemId);
    return true;
  }

  /** Grabs under way. */
  const reserved = new Set<MissingTarget>();

  function isReserved({ itemId, episodeId, versionId }: MissingTarget): boolean {
    return [...reserved].some(
      (held) => held.itemId === itemId && held.versionId === versionId && sharesTarget(held.episodeId, episodeId),
    );
  }

  async function grab(input: Parameters<DownloadService["grab"]>[0]): Promise<void> {
    const { itemId, episodeId = null, versionId = null } = input;
    const entry = { itemId, episodeId, versionId };
    if (input.automatic === true && isReserved(entry)) {
      throw new GrabReservedError();
    }
    reserved.add(entry);
    try {
      if (!(await importAgain(input))) {
        await send(input);
      }
    } finally {
      reserved.delete(entry);
    }
  }

  async function retryDownload(downloadId: number): Promise<RetryResult> {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      throw new Error("Download not found.");
    }

    /** A refusal when the row has changed or the target is being downloaded elsewhere, else null. */
    const refusal = (): RetryResult | null => {
      if (downloads.findDownload(downloadId)?.status !== download.status) {
        return failedRetry("changed", "it was changed while the search was running.");
      }
      const { itemId: ofItem, episodeId, versionId } = download;
      return (ofItem !== null && isReserved({ itemId: ofItem, episodeId, versionId })) ||
        hasOtherDownloadInFlight({ library, downloads }, download)
        ? { grabbed: false, releaseTitle: null, reason: RETRY_REFUSED_REASON }
        : null;
    };
    const refused = refusal();
    if (refused !== null) {
      return refused;
    }

    const noClient = missingClientReason(downloads.listDownloadClients(), download.downloadClientId);
    if (noClient !== null) {
      return failedRetry("noClient", noClient);
    }

    /** With no other release to grab, watches the same torrent again if the client has it. */
    const requeue = async (miss: RetryMiss): Promise<RetryResult> => {
      let listed: boolean;
      try {
        const adapter = clientAdapter(download.downloadClientId);
        await adapter.login();
        const torrents = await adapter.list();
        const hash = download.clientId.toLowerCase();
        listed = torrents.some((torrent) => torrent.id.toLowerCase() === hash);
      } catch (error) {
        logger.error("retry could not ask the download client", {
          downloadId,
          error: error instanceof Error ? error.message : String(error),
        });
        return failedRetry("unreachable", RETRY_UNREACHABLE);
      }
      // Checked again: a search and the client give other grabs time to start.
      const busy = refusal();
      if (busy !== null) {
        return busy;
      }
      if (!listed) {
        return RETRY_GONE[miss];
      }
      downloads.updateDownload(downloadId, {
        status: "grabbed",
        error: "",
        attempts: (download.attempts ?? 0) + 1,
        completedAt: null,
      });
      return { grabbed: false, releaseTitle: null, reason: null, watched: miss };
    };

    const { itemId } = download;
    if (itemId === null || indexers === undefined || grabDecision === undefined) {
      return requeue("unsearched");
    }
    const item = library.findItemById(itemId);
    if (item === null) {
      return requeue("unsearched");
    }

    const activeTitles = new Set(
      downloads
        .listDownloads({ itemId })
        .filter((row) => row.id !== downloadId && row.status !== "deleted" && row.status !== "failed")
        .map((row) => row.releaseTitle),
    );

    let next;
    try {
      next = await findNextRelease({
        indexers,
        grabDecision,
        item,
        currentTitle: download.releaseTitle,
        versionId: download.versionId,
        excludeTitles: activeTitles,
      });
    } catch (error) {
      logger.error("retry search failed", {
        downloadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return requeue("search");
    }

    if (next === null) {
      return requeue("none");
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
        versionId: download.versionId,
      });
    } catch (error) {
      logger.error("retry grab failed", {
        downloadId,
        title: next.title,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof AlreadyGrabbedError) {
        return failedRetry("queued", `"${next.title}" is already in the queue. Check it there.`);
      }
      if (error instanceof ReleaseRejectedError) {
        return failedRetry(
          "rejected",
          `the download client refused "${next.title}". Choose another release with Manual search on the item page.`,
        );
      }
      const { kind, happened } = handOverProblem(error, next.title);
      if (kind === "unreachable") {
        return failedRetry("unreachable", RETRY_UNREACHABLE);
      }
      return kind === "noLink"
        ? failedRetry("rejected", `${happened}. Choose another release with Manual search on the item page.`)
        : failedRetry("unconfirmed", `${happened}. ${checkQueueFirst()}`);
    }

    downloads.createHistory({
      itemId,
      episodeId: download.episodeId ?? null,
      eventType: "retry",
      data: { previous: download.releaseTitle, next: next.title },
    });
    const grabbed = { grabbed: true, releaseTitle: next.title, reason: null };
    // Resumed, removed or finished while the replacement was grabbed: that stands.
    const current = downloads.findDownload(downloadId);
    if (current !== null && current.status !== download.status) {
      return { ...grabbed, note: keptNote(download.releaseTitle, current) };
    }
    downloads.updateDownload(downloadId, {
      status: "deleted",
      error: `Replaced by ${next.title}`,
      completedAt: null,
    });
    return grabbed;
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
      library.touchItem(itemId);
    }
  }

  /** For a failure after which nothing else is searched for. */
  function failForGood(downloadId: number, reason: string): void {
    failDownload(downloadId, reason);
    publish?.("download.failed", { downloadId });
  }

  function requireDownload(downloadId: number): DownloadRow {
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      throw new Error("Download not found.");
    }
    return download;
  }

  function clientDisabled({ downloadClientId }: DownloadRow): boolean {
    return downloads.findDownloadClient(downloadClientId)?.enabled === false;
  }

  /** Runs one command on the client of a download. */
  async function command(
    download: DownloadRow,
    name: "pause" | "resume" | "delete",
    run: (adapter: DownloadClient) => Promise<void>,
  ): Promise<ClientOutcome> {
    try {
      const adapter = clientAdapter(download.downloadClientId);
      await adapter.login();
      await run(adapter);
      return "done";
    } catch (error) {
      logger.error(`download ${name} failed`, {
        downloadId: download.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return "unreachable";
    }
  }

  async function pause(downloadId: number): Promise<ClientOutcome> {
    const download = requireDownload(downloadId);
    if (clientDisabled(download)) {
      return "disabled";
    }
    const outcome = await command(download, "pause", async (adapter) => {
      await adapter.pause(download.clientId);
    });
    if (outcome === "done") {
      downloads.updateDownload(downloadId, { status: "paused" });
    }
    return outcome;
  }

  async function resume(downloadId: number): Promise<ClientOutcome> {
    const download = requireDownload(downloadId);
    if (clientDisabled(download)) {
      return "disabled";
    }
    const outcome = await command(download, "resume", async (adapter) => {
      await adapter.resume(download.clientId);
    });
    if (outcome === "done") {
      downloads.updateDownload(downloadId, { status: "downloading" });
    }
    return outcome;
  }

  /** Deletes what a usenet client unpacked, which it leaves in place when the job is removed. */
  function deleteJobFiles({ itemId, downloadClientId }: DownloadRow, job: ClientItem): void {
    const client = downloads.findDownloadClient(downloadClientId);
    const source = client === null || job.contentPath === "" ? null : torrentSourcePath(client.pathMapping, job);
    if (source !== null && !(itemId !== null && libraryUses(options.db, { itemId, source, files: [] }))) {
      rmSync(source, { recursive: true, force: true });
    }
  }

  async function del(download: DownloadRow, deleteFiles: boolean): Promise<ClientOutcome> {
    const outcome = await command(download, "delete", async (adapter) => {
      const usenet = isUsenet(downloads.findDownloadClient(download.downloadClientId));
      const wanted = download.clientId.toLowerCase();
      const jobs = usenet && deleteFiles ? await adapter.list() : [];
      const job = jobs.find(({ id }) => id.toLowerCase() === wanted);
      await adapter.remove(download.clientId, deleteFiles);
      if (job !== undefined) {
        deleteJobFiles(download, job);
      }
    });
    downloads.updateDownload(download.id, { status: "deleted" });
    return outcome;
  }

  async function removeOnce(downloadId: number): Promise<RemovedDownload | null> {
    const download = requireDownload(downloadId);
    const disabled = clientDisabled(download);
    let torrent: RemovedTorrent | null = null;
    if (!disabled) {
      try {
        torrent = await clientAdapter(download.downloadClientId).capture(download.clientId);
      } catch (error) {
        logger.warn("removed torrent could not be kept for undo", {
          downloadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // It may have finished while the client was asked.
    if (!canBeRemoved(requireDownload(downloadId).status)) {
      return null;
    }
    let stillInClient = disabled;
    if (disabled) {
      downloads.updateDownload(downloadId, { status: "deleted" });
    } else {
      stillInClient = (await del(download, false)) === "unreachable";
    }
    downloads.createHistory({
      itemId: download.itemId,
      episodeId: download.episodeId,
      eventType: "removed",
      data: { releaseTitle: download.releaseTitle },
    });
    const final = !stillInClient && isUsenet(downloads.findDownloadClient(download.downloadClientId));
    return { torrent, stillInClient, ...(disabled ? { disabled } : {}), ...(final ? { final } : {}) };
  }

  /** Downloads whose removal is under way. */
  const removing = new Set<number>();

  async function remove(downloadId: number): Promise<RemovedDownload | null> {
    if (removing.has(downloadId)) {
      return null;
    }
    removing.add(downloadId);
    try {
      return await removeOnce(downloadId);
    } finally {
      removing.delete(downloadId);
    }
  }

  /** Takes a hopeless download and its partial files out of the client, and blocks its release. */
  async function removeHopeless(hopeless: HopelessDownload, keepFiles: boolean): Promise<boolean> {
    const { downloadId, reason, torrent } = hopeless;
    const running = (): DownloadRow | null => {
      const row = downloads.findDownload(downloadId);
      return row !== null && hopeless.while.includes(row.status) ? row : null;
    };
    const download = running();
    if (download === null || removing.has(downloadId)) {
      return false;
    }
    removing.add(downloadId);
    try {
      const outcome = await command(download, "delete", async (adapter) => {
        await adapter.remove(download.clientId, !keepFiles);
        if (!keepFiles && isUsenet(downloads.findDownloadClient(download.downloadClientId))) {
          deleteJobFiles(download, torrent);
        }
      });
      // Not removed: the next poll tries again.
      if (outcome !== "done" || running() === null) {
        return false;
      }
      failDownload(downloadId, reason);
      const { itemId, releaseTitle, indexerId } = download;
      if (!releases.isBlocklisted(releaseTitle)) {
        releases.addToBlocklist({ itemId, releaseTitle, indexerId, reason });
      }
      return true;
    } finally {
      removing.delete(downloadId);
    }
  }

  async function restoreRemoved(
    download: DownloadRow,
    { previousStatus, torrent = null }: DownloadChange,
  ): Promise<RestoreResult> {
    const disabled = clientDisabled(download);
    // A torrent that was taken out can only be added again by an enabled client.
    if (disabled && torrent !== null) {
      return "disabled";
    }
    // The poller fails a running download whose torrent the client does not list.
    if (!disabled && (torrent !== null || NEEDS_TORRENT.has(previousStatus))) {
      try {
        const adapter = clientAdapter(download.downloadClientId);
        const torrents = await adapter.list();
        const wanted = download.clientId.toLowerCase();
        const listed = torrents.some((entry) => entry.id.toLowerCase() === wanted);
        if (!listed && torrent === null) {
          return "missing";
        }
        if (!listed && torrent !== null) {
          await adapter.restore(torrent, previousStatus === "paused");
        }
      } catch (error) {
        logger.error("removed torrent could not be added again", {
          downloadId: download.id,
          error: error instanceof Error ? error.message : String(error),
        });
        // Nothing was taken out of a client that could not be asked at the removal either.
        if (torrent !== null) {
          return "failed";
        }
      }
    }
    downloads.updateDownload(download.id, { status: previousStatus });
    return "restored";
  }

  async function restore(change: DownloadChange): Promise<RestoreResult> {
    const { downloadId, action, previousStatus, replacedBy = null, previousError } = change;
    const download = downloads.findDownload(downloadId);
    if (download === null) {
      return "gone";
    }
    const refused = undoRefusal(downloads, { ...change, releaseTitle: download.releaseTitle });
    if (refused !== null) {
      return refused.result;
    }
    if (action === "removed") {
      return restoreRemoved(download, change);
    }
    const resumes = action === "paused";
    if (resumes || (action === "resumed" && previousStatus === "paused")) {
      if (clientDisabled(download)) {
        return "disabled";
      }
      const outcome = await command(download, resumes ? "resume" : "pause", async (adapter) => {
        await (resumes ? adapter.resume(download.clientId) : adapter.pause(download.clientId));
      });
      if (outcome === "unreachable") {
        return "failed";
      }
      // The row may have moved on while the client was asked.
      const status = downloads.findDownload(downloadId)?.status ?? "";
      if (status !== "paused" && status !== "grabbed" && status !== "downloading") {
        return "changed";
      }
    }
    const error = previousError ?? (replacedBy === null ? undefined : "");
    downloads.updateDownload(downloadId, {
      status: previousStatus,
      ...(error === undefined ? {} : { error }),
    });
    return "restored";
  }

  async function peers(): Promise<ReadonlyMap<string, TorrentPeers>> {
    const found = new Map<string, TorrentPeers>();
    const clients = downloads.listDownloadClients();
    // A client known to be silent is not asked again here; the poll notices its return.
    const silent = new Set(health.silent(clients).map((client) => client.id));
    const deadline = AbortSignal.timeout(options.timeouts?.peers ?? PEERS_TIMEOUT_MS);
    await Promise.all(
      clients
        .filter((client) => client.enabled && !isUsenet(client) && !silent.has(client.id))
        .map(async (client) => {
          try {
            const adapter = clientAdapter(client.id, deadline);
            await adapter.login();
            for (const { id, numSeeders, numPeers } of await adapter.list()) {
              found.set(id.toLowerCase(), { numSeeders, numPeers });
            }
          } catch {
            // The poller reports a client that does not answer.
          }
        }),
    );
    return found;
  }

  async function deleteDownloads(
    downloadIds: readonly number[],
    deleteFiles: boolean,
  ): Promise<readonly DeletedDownloadOutcome[]> {
    const uniqueIds = [...new Set(downloadIds)];
    const targets = uniqueIds.flatMap((id) => {
      const download = downloads.findDownload(id);
      return download === null || download.status === "deleted" ? [] : [download];
    });
    const outcomes = await Promise.all(
      targets.map(async (download): Promise<DeletedDownloadOutcome> => {
        if (clientDisabled(download)) {
          return { downloadId: download.id, releaseTitle: download.releaseTitle, outcome: "disabled" };
        }
        const outcome = await del(download, deleteFiles);
        return { downloadId: download.id, releaseTitle: download.releaseTitle, outcome };
      }),
    );
    return outcomes;
  }

  async function deleteForItem(itemId: number, deleteFiles: boolean, versionId?: number): Promise<void> {
    await Promise.all(
      downloads
        .listDownloadsByItem(itemId)
        .filter(
          (download) => download.status !== "deleted" && (versionId === undefined || download.versionId === versionId),
        )
        .map(async (download) => {
          await del(download, deleteFiles);
        }),
    );
  }

  async function cleanupImportedTorrent(
    download: DownloadRow,
    { client, source }: { readonly client: DownloadClientRow; readonly source: string },
    result: ImportResult,
  ): Promise<void> {
    const placed = new Set(result.files.map((file) => file.path));
    // A release already named like the library file is that file.
    const sourceFiles = result.sourceFiles.filter((sourceFile) => !placed.has(sourceFile));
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
      await adapter.remove(download.clientId, false);
    } catch (error) {
      logger.warn("remove torrent after import failed", {
        downloadId: download.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    for (const sourceFile of sourceFiles) {
      pruneEmptyParents(sourceFile, client);
    }
    const { id, itemId, releaseTitle } = download;
    if (isUsenet(client) && itemId !== null) {
      const left = clearImportedJob(options.db, { itemId, source, files: result.sourceFiles });
      logger.info("removed an imported usenet download", { downloadId: id, releaseTitle, otherFiles: left });
    }
  }

  /** Whether an import ends a download in its client. Nothing seeds a usenet download. */
  function removesImported(client: DownloadClientRow): boolean {
    return isUsenet(client) || readCoreSettings(settings).removeTorrent === "atOnce";
  }

  /** The import went through, so the download no longer waits for one. */
  function settleImport(download: DownloadRow, { sourceFiles }: ImportResult): void {
    rememberImportedFiles(options.db, download.id, sourceFiles);
    importFailures.delete(download.id);
    if (download.error.startsWith(IMPORT_WAITS) || keptFilesOnDisk(download.error)) {
      downloads.updateDownload(download.id, { error: "" });
    }
  }

  /**
   * Where the download's own files are, if those were imported and the client has
   * finished it. The admin can import from any folder, and files that are not the
   * download's must not be removed with it.
   */
  async function ownSource(
    download: DownloadRow,
    client: DownloadClientRow,
    result: ImportResult,
  ): Promise<string | null> {
    const torrents = await clientAdapter(client.id).list();
    const wanted = download.clientId.toLowerCase();
    const torrent = torrents.find((entry) => entry.id.toLowerCase() === wanted);
    const source = torrent === undefined ? null : torrentSourcePath(client.pathMapping, torrent);
    if (torrent === undefined || source === null || torrent.progress < 1) {
      return null;
    }
    return areWithin(result.sourceFiles, source) ? source : null;
  }

  async function importDownload(
    ...[downloadId, input]: Parameters<ImportPipeline["importDownload"]>
  ): Promise<ImportResult> {
    if (importPipeline === undefined) {
      throw new Error("Imports are not set up.");
    }
    const download = requireDownload(downloadId);
    let result: ImportResult;
    try {
      result = await importPipeline.importDownload(downloadId, input);
    } catch (error) {
      // A pack that is only partly worse, and files that may not be the book, are first put to
      // the admin, so nothing is blocked yet.
      const asks =
        input.askFirst === true &&
        (error instanceof ConfirmableImportError || (error instanceof BetterFilesError && error.leftOut < error.total));
      if (!asks) {
        recordBlockedImport({ downloads, logger }, download, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    settleImport(download, result);
    const client = downloads.findDownloadClient(download.downloadClientId);
    if (client !== null && removesImported(client)) {
      try {
        const source = await ownSource(download, client, result);
        if (source !== null) {
          await cleanupImportedTorrent(download, { client, source }, result);
        }
      } catch (error) {
        logger.warn("remove torrent after import failed", {
          downloadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  async function autoImport(download: DownloadRow, torrent: ClientItem, client: DownloadClientRow): Promise<void> {
    if (importPipeline === undefined || !readCoreSettings(settings).autoImport) {
      return;
    }
    const sourcePath = torrentSourcePath(client.pathMapping, torrent);
    let imported = false;
    try {
      if (sourcePath === null) {
        throw new Error("The download has no folder of its own; import it manually");
      }
      const result = await importPipeline.importDownload(download.id, { sourcePath });
      imported = true;
      settleImport(download, result);
      if (removesImported(client)) {
        await cleanupImportedTorrent(download, { client, source: sourcePath }, result);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // An error after the import, such as from the client, blocks nothing.
      if (!imported && recordBlockedImport({ downloads, logger }, download, message)) {
        publish?.("import.blocked", { downloadId: download.id, reason: message });
      }
      if (importFailures.get(download.id) !== message) {
        importFailures.set(download.id, message);
        if (message.startsWith(IMPORT_WAITS) || keptFilesOnDisk(message)) {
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

  async function removeAllHopeless(
    hopeless: readonly HopelessDownload[],
    torrents: readonly ClientItem[],
  ): Promise<readonly number[]> {
    const removed: number[] = [];
    for (const entry of hopeless) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time to the client
      if (await removeHopeless(entry, sharesFiles(entry.torrent, torrents))) {
        removed.push(entry.downloadId);
      }
    }
    return removed;
  }

  /**
   * Removes the torrents that the client has seeded to its own limits, once their
   * files are in the library. Files the library or another torrent uses stay.
   */
  async function removeSeeded(client: DownloadClientRow, torrents: readonly ClientItem[]): Promise<void> {
    if (!client.enabled || readCoreSettings(settings).removeTorrent !== "seeded") {
      return;
    }
    for (const torrent of torrents.filter((one) => one.finishedSeeding)) {
      const download = downloads.findDownloadByClientId(torrent.id);
      const source = torrentSourcePath(client.pathMapping, torrent);
      if (download?.status !== "imported" || download.itemId === null || source === null) {
        continue;
      }
      const { id, itemId, clientId, releaseTitle } = download;
      const files = importedFiles(options.db, id);
      // With its files gone from the library, the torrent is what they can be imported from again.
      if (files.length === 0 || !areWithin(files, source) || downloads.lostImports(itemId).has(id)) {
        continue;
      }
      const deleteFiles = !sharesFiles(torrent, torrents) && !libraryUses(options.db, { itemId, source, files });
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time to the client
      const outcome = await command(download, "delete", async (adapter) => {
        await adapter.remove(clientId, deleteFiles);
      });
      if (outcome === "done") {
        logger.info("removed a torrent that finished seeding", { downloadId: id, releaseTitle, deleteFiles });
      }
    }
  }

  async function listWatched(
    client: DownloadClientRow,
  ): Promise<{ readonly torrents: readonly ClientItem[]; readonly watchedMs: number }> {
    const adapter = adapterFor(client);
    try {
      const torrents = await health.watch(client.id, async () => {
        await adapter.login();
        return adapter.list();
      });
      timeLeft.note(client.id, torrents);
      return { torrents, watchedMs: stallClock.answered(client.id) };
    } catch (error) {
      timeLeft.forget(client.id);
      stallClock.silent(client.id);
      throw error;
    }
  }

  /**
   * A download deleted outside Cevarr (e.g. removed in qBittorrent) is no longer
   * in the client list. Fails it so the item stops showing as downloading
   * instead of stuck forever.
   */
  function settleMissing(client: DownloadClientRow, torrents: readonly ClientItem[]): void {
    const seenHashes = new Set(torrents.map((torrent) => torrent.id.toLowerCase()));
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
      const retried = isUsenet(client) ? retriedJob(downloads, download, torrents) : undefined;
      if (retried !== undefined) {
        downloads.updateDownload(download.id, { clientId: retried.id });
        continue;
      }
      // Allow a grace period for freshly grabbed torrents the client is
      // still registering after the add call.
      const grabbedAt = new Date(download.grabbedAt).getTime();
      if (!Number.isNaN(grabbedAt) && Date.now() - grabbedAt < 90_000) {
        continue;
      }
      failForGood(download.id, "Torrent no longer present in download client");
    }
  }

  async function pollClient(client: DownloadClientRow): Promise<readonly number[]> {
    const removed: number[] = [];
    try {
      const { torrents, watchedMs } = await listWatched(client);
      const { stalledHours } = readCoreSettings(settings);
      const hopeless: HopelessDownload[] = [];
      const completed: { readonly downloadId: number; readonly torrent: ClientItem }[] = [];
      for (const torrent of torrents) {
        const download = downloads.findDownloadByClientId(torrent.id);
        if (download === null) {
          continue;
        }
        if (download.status === "imported" || download.status === "deleted") {
          continue;
        }
        if (torrent.state === "failed") {
          if (download.status !== "failed" && client.enabled && torrent.badRelease === true) {
            const reason = badReleaseReason(torrent.error);
            hopeless.push({ downloadId: download.id, torrent, reason, while: ["grabbed", "downloading", "paused"] });
          } else if (download.status !== "failed") {
            failForGood(download.id, torrent.error);
          }
          continue;
        }
        if (torrent.state === "completed") {
          const updated = downloads.updateDownload(download.id, {
            status: "completed",
            error: waitingError(download, torrent),
            progress: 1,
            completedAt: new Date().toISOString(),
            savePath: displayedSavePath(client.pathMapping, torrent),
          });
          if (updated !== null) {
            completed.push({ downloadId: updated.id, torrent });
          }
          continue;
        }

        // A failed row stays failed until it completes or the admin retries it.
        if (download.status === "failed") {
          continue;
        }

        const idleMs = stallClock.observe(download.id, torrent, watchedMs);
        if (client.enabled && stalledHours > 0 && idleMs >= stalledHours * 60 * 60 * 1000) {
          const reason = stalledReason(idleMs);
          hopeless.push({ downloadId: download.id, torrent, reason, while: ["downloading"] });
        }
        if (torrent.state !== "busy") {
          downloads.updateDownload(download.id, {
            status: torrent.state === "paused" ? "paused" : "downloading",
            error: waitingError(download, torrent),
            progress: Math.round(torrent.progress * 100) / 100,
            savePath: displayedSavePath(client.pathMapping, torrent),
          });
        }
      }
      settleMissing(client, torrents);
      removed.push(...(await removeAllHopeless(hopeless, torrents)));
      await removeSeeded(client, torrents);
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
    return removed;
  }

  async function poll(): Promise<readonly number[]> {
    const clients = downloads.listDownloadClients();
    const removed = await Promise.all(
      clients.map(async (client) => {
        const ids = await pollClient(client);
        return ids;
      }),
    );
    return removed.flat();
  }

  async function importPath(
    ...[input]: Parameters<ImportPipeline["importPath"]>
  ): ReturnType<ImportPipeline["importPath"]> {
    if (importPipeline === undefined) {
      throw new Error("Imports are not set up.");
    }
    const result = await importPipeline.importPath(input);
    return result;
  }

  return {
    grab,
    retryDownload,
    failDownload,
    pause,
    resume,
    remove,
    restore,
    deleteForItem,
    deleteDownloads,
    importDownload,
    importPath,
    peers,
    poll,
    silentClients: () => health.silent(downloads.listDownloadClients()),
    lastAnswer: health.lastAnswer,
    secondsLeft: timeLeft.of,
  };
}
