/* eslint-disable import/max-dependencies -- the service joins the module's parts */
import type { Database } from "bun:sqlite";
import path from "node:path";
import type { Logger } from "../../core/logging";
import type { AppEvents } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { downloadSubtitle, type DownloadOutcome } from "./download";
import {
  createFolderListings,
  examineVideo,
  type ExaminedVideo,
  type FolderListings,
  type FoundSubtitle,
} from "./examine";
import { fileHash, isWritable } from "./files";
import { missingLanguages } from "./missing";
import {
  SubtitleProviderError,
  type OpenSubtitlesClient,
  type OpenSubtitlesState,
} from "./opensubtitles-types";
import { removeOwnFile, removeSubtitlesOf } from "./own-files";
import { createSerialQueue } from "./queue";
import { candidateKey, chooseSubtitles, type Choice } from "./release-match";
import {
  createSubtitleRepository,
  type SubtitleFileRow,
  type SubtitleRepository,
  type VideoFile,
} from "./repository";
import { readSubtitleSettings, type SubtitleSettings } from "./settings";
import type { SubtitleCandidate, SubtitleWish } from "./types";

/** Files searched in one run of the job; later runs continue. */
const FILES_PER_RUN = 100;
/** Download requests spent on one missing language in one run. */
const DOWNLOADS_PER_WISH = 2;
/** Write errors that every further file would meet too. */
const STORAGE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EROFS"]);
/** Manual search results kept for the download buttons. */
const KEPT_SEARCHES = 20;
/** Failures after which asking again in the same run is pointless. */
const STOPPING = new Set([
  "notConfigured",
  "credentials",
  "quota",
  "linkHost",
  "rateLimited",
  "unavailable",
]);

export interface RunStats extends Record<string, unknown> {
  readonly filesChecked: number;
  readonly searched: number;
  readonly downloaded: number;
  readonly missing: number;
  /** Files left out because their folder cannot be written to. */
  readonly unwritable: number;
  readonly stoppedBy: string | null;
}

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
}

/** The results of a manual search, and the version of the file they belong to. */
interface ManualSearch {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly wishes: readonly SubtitleWish[];
  readonly candidates: readonly SubtitleCandidate[];
}

/** A manual search result and the wish it would fill. */
export interface SearchResult {
  readonly wish: SubtitleWish;
  readonly choice: Choice;
}

export interface VideoView {
  readonly video: VideoFile;
  /** False without configured languages; nothing on disk is read then. */
  readonly configured: boolean;
  readonly onDisk: boolean;
  readonly existing: readonly FoundSubtitle[];
  readonly missing: readonly SubtitleWish[];
  /** Files Cevarr wrote that are still as written. */
  readonly own: readonly SubtitleFileRow[];
  readonly results: readonly SearchResult[] | null;
  /** True when the last search was for another version of the file. */
  readonly staleResults: boolean;
  readonly writable: boolean;
  /** Why the file cannot be searched; null when it can. */
  readonly searchBlocked: string | null;
  /** Until when runs leave the file alone; null when they do not. */
  readonly waitUntil: string | null;
}

export interface SubtitleService {
  readonly repository: SubtitleRepository;
  readonly settings: () => SubtitleSettings;
  readonly providerState: () => OpenSubtitlesState;
  readonly testLogin: () => Promise<ActionResult>;
  readonly importFinished: (payload: AppEvents["import.finished"]) => void;
  readonly mediaDeleted: (payload: AppEvents["media.deleted"]) => void;
  /** Searches what is missing; a call during a run shares its result. */
  readonly runSearch: () => Promise<RunStats>;
  /** Starts a run without waiting for it. */
  readonly searchNow: () => "started" | "running";
  readonly view: (mediaFileId: number) => Promise<VideoView | null>;
  readonly manualSearch: (mediaFileId: number) => Promise<ActionResult>;
  readonly manualDownload: (mediaFileId: number, key: string) => Promise<ActionResult>;
  readonly removeAndBlock: (mediaFileId: number, subtitleId: number) => Promise<ActionResult>;
  /** Takes a result of the last manual search off the blocklist. */
  readonly allowAgain: (mediaFileId: number, key: string) => ActionResult;
  readonly setExcluded: (mediaFileId: number, excluded: boolean) => boolean;
  /** Resolves once the queued work has ended. */
  readonly idle: () => Promise<void>;
  /** Ends the queued work, before the database closes. */
  readonly stop: () => Promise<void>;
}

export interface SubtitleServiceOptions {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly provider: OpenSubtitlesClient;
  readonly now?: () => number;
}

interface Inspected {
  readonly video: VideoFile;
  readonly examined: ExaminedVideo;
  readonly missing: readonly SubtitleWish[];
}

interface FileResult {
  readonly searched: boolean;
  readonly downloaded: number;
  readonly stoppedBy: string | null;
}

const NOTHING: FileResult = { searched: false, downloaded: 0, stoppedBy: null };

const GONE_RESULT = "That result is no longer at hand. Search again.";

function isEligible(video: VideoFile): boolean {
  return (
    video.monitored && !video.excluded && (video.type !== "series" || video.episodes.length > 0)
  );
}

/** The TMDB id of the title, when it has one that can be searched by. */
function searchId(video: VideoFile): string | null {
  return video.idProvider === "tmdb" && /^0*[1-9]\d*$/u.test(video.providerId)
    ? video.providerId
    : null;
}

function searchBlocker(video: VideoFile, examined: ExaminedVideo): string | null {
  return searchId(video) === null && examined.probe.moviehash === null
    ? "This title has no TMDB id and the video has no file hash, so there is nothing to search by."
    : null;
}

function isCurrent(search: ManualSearch, video: VideoFile, examined: ExaminedVideo): boolean {
  return (
    search.path === video.path &&
    search.size === examined.stamp.size &&
    search.mtimeMs === examined.stamp.mtimeMs
  );
}

/** Whether a wish was tried and not met, so that the due rules apply to it. */
function isMiss(outcome: DownloadOutcome | null): boolean {
  return outcome === null || !["written", "gone", "unneeded"].includes(outcome.status);
}

function isStorageFull(outcome: DownloadOutcome | null): boolean {
  return outcome?.status === "writeFailed" && STORAGE_ERRORS.has(outcome.code);
}

function sameWish(left: SubtitleWish, right: SubtitleWish): boolean {
  return left.language === right.language && left.variant === right.variant;
}

function failure(error: unknown): ActionResult {
  if (error instanceof SubtitleProviderError) {
    return { ok: false, message: error.message };
  }
  throw error;
}

/** How fit a result is to show for a candidate that several wishes considered. */
function fitness({ choice }: SearchResult): number {
  if (choice.automatic) {
    return 2;
  }
  return choice.reason === "needsHash" || choice.reason === "belowMinimumMatch" ? 1 : 0;
}

const OUTCOME_MESSAGES: Record<Exclude<DownloadOutcome["status"], "written">, string> = {
  refused: "The downloaded file is not a usable subtitle. It has been blocked.",
  failed: "OpenSubtitles did not deliver this subtitle.",
  exists: "A subtitle file with this name already exists. Remove that file first.",
  ownExists: 'A subtitle file with this name already exists. Use "Remove and block" on it first.',
  gone: "The video changed during the download. Search again.",
  unwritable: "The video's folder is not writable.",
  unneeded: "That subtitle is no longer needed.",
  nameTooLong: "The subtitle's name would be too long. Give the video a shorter name.",
  writeFailed: "The subtitle could not be written.",
};

// eslint-disable-next-line eslint/max-lines-per-function -- the operations share the queue and the caches
export function createSubtitleService(options: SubtitleServiceOptions): SubtitleService {
  const { logger, provider } = options;
  const now = options.now ?? Date.now;
  const repository = createSubtitleRepository(options.db, now);
  const queue = createSerialQueue();
  const searches = new Map<number, ManualSearch>();
  const openListings = new Set<FolderListings>();
  let run: Promise<RunStats> | null = null;

  const settings = (): SubtitleSettings => readSubtitleSettings(options.settings, logger);

  function stateReason(): string | null {
    const state = provider.state();
    if (state.status === "ready") {
      return null;
    }
    return state.status === "parked" ? state.kind : state.status;
  }

  async function background(task: Promise<unknown>): Promise<void> {
    try {
      await task;
    } catch (error) {
      logger.error("subtitle work failed", { error });
    }
  }

  function detach(task: Promise<unknown>): void {
    // eslint-disable-next-line typescript/no-floating-promises -- background() reports failures
    background(task);
  }

  /** What an eligible file is missing, recorded for the list and the job. */
  async function inspect(
    mediaFileId: number,
    listings: FolderListings,
    preferences: SubtitleSettings,
  ): Promise<Inspected | null> {
    const video = repository.findVideo(mediaFileId);
    const examined =
      video !== null && isEligible(video) && preferences.languages.length > 0
        ? await examineVideo({ repository, video, listings, ...preferences })
        : null;
    if (video === null || examined === null) {
      repository.clearSearches(mediaFileId);
      return null;
    }
    const missing = missingLanguages({
      wanted: preferences.languages,
      onlyFirst: preferences.onlyFirst,
      existing: examined.existing,
    });
    repository.syncSearches(mediaFileId, missing);
    return { video, examined, missing };
  }

  function choose(
    inspected: { readonly video: VideoFile },
    wish: SubtitleWish,
    candidates: readonly SubtitleCandidate[],
  ): Choice[] {
    const { video } = inspected;
    const [first] = video.episodes;
    const renumbered =
      first !== undefined &&
      ((first.tvdbSeason !== null && first.tvdbSeason !== first.season) ||
        (first.tvdbEpisode !== null && first.tvdbEpisode !== first.episode));
    return chooseSubtitles(candidates, {
      wish,
      season: first?.season ?? null,
      episode: first?.episode ?? null,
      videoRelease: video.releaseTitle ?? path.basename(video.path),
      blocklisted: repository.blocklisted(),
      minimumMatch: settings().minimumMatch,
      requireHash: video.episodes.length > 1 || renumbered,
    });
  }

  async function askProvider(
    video: VideoFile,
    examined: ExaminedVideo,
    wishes: readonly SubtitleWish[],
  ): Promise<SubtitleCandidate[]> {
    const [first] = video.episodes;
    const tmdbId = searchId(video);
    const candidates = await provider.search({
      tmdbId,
      episode:
        first === undefined || tmdbId === null
          ? null
          : { season: first.season, episode: first.episode },
      languages: [...new Set(wishes.map((wish) => wish.language))],
      moviehash: examined.probe.moviehash,
    });
    // Without an id only the hash says that a result is for this video.
    return tmdbId === null ? candidates.filter((candidate) => candidate.hashMatch) : candidates;
  }

  /** The results of a manual search, ranked against the blocklist as it is now. */
  function rank(video: VideoFile, manual: ManualSearch): SearchResult[] {
    const found = new Map<string, SearchResult>();
    for (const wish of manual.wishes) {
      for (const choice of choose({ video }, wish, manual.candidates)) {
        const key = candidateKey(choice.candidate);
        const earlier = found.get(key);
        if (earlier === undefined || fitness({ wish, choice }) > fitness(earlier)) {
          found.set(key, { wish, choice });
        }
      }
    }
    return [...found.values()].toSorted(
      (left, right) => Number(right.choice.automatic) - Number(left.choice.automatic),
    );
  }

  /** Tries the automatic candidates of one wish until one is written. */
  async function fillWish(
    inspected: Inspected,
    { wish, sending }: { readonly wish: SubtitleWish; readonly sending: () => void },
    candidates: readonly SubtitleCandidate[],
  ): Promise<DownloadOutcome | null> {
    let outcome: DownloadOutcome | null = null;
    const choices = choose(inspected, wish, candidates).filter((entry) => entry.automatic);
    for (const choice of choices.slice(0, DOWNLOADS_PER_WISH)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the next candidate is tried only when this one fails
      outcome = await downloadSubtitle(
        { repository, provider, logger },
        { ...inspected, wish, choice, settings: settings(), automatic: true, sending },
      );
      if (outcome.status !== "refused" && outcome.status !== "failed") {
        break;
      }
    }
    return outcome;
  }

  /** Searches one file for a run; folders in `refusing` took no write earlier in it. */
  // eslint-disable-next-line eslint/max-lines-per-function -- one file's search, start to end
  async function searchFile(
    mediaFileId: number,
    listings: FolderListings,
    refusing: Set<string>,
  ): Promise<FileResult> {
    const preferences = settings();
    let inspected = await inspect(mediaFileId, listings, preferences);
    // Inspected first: a changed file ends its own wait.
    if (
      inspected === null ||
      repository.waitUntil(mediaFileId) !== null ||
      refusing.has(path.dirname(inspected.video.path)) ||
      searchBlocker(inspected.video, inspected.examined) !== null ||
      !(await isWritable(path.dirname(inspected.video.path)))
    ) {
      return NOTHING;
    }
    const due = repository
      .dueSearches(mediaFileId)
      .filter((wish) => inspected?.missing.some((missing) => sameWish(missing, wish)) === true);
    const blocked = stateReason();
    if (due.length === 0 || blocked !== null) {
      return { ...NOTHING, stoppedBy: due.length === 0 ? null : blocked };
    }
    let downloaded = 0;
    let searched = false;
    // Set as a download goes out, so that it holds even if the run breaks off.
    const sending = (): void => {
      if (downloaded === 0) {
        repository.startWait(mediaFileId);
      }
    };
    repository.recordAttempt(mediaFileId);
    try {
      const candidates = await askProvider(inspected.video, inspected.examined, due);
      searched = true;
      // In the configured order of preference.
      for (const wish of preferences.languages.filter((entry) =>
        due.some((other) => sameWish(entry, other)),
      )) {
        if (!inspected.missing.some((missing) => sameWish(missing, wish))) {
          continue;
        }
        // eslint-disable-next-line eslint/no-await-in-loop -- one download decides what the next wish still needs
        const outcome = await fillWish(inspected, { wish, sending }, candidates);
        if (outcome?.status === "written") {
          downloaded += 1;
          repository.clearWait(mediaFileId);
          listings.add(path.dirname(inspected.video.path), outcome.name);
          for (const other of openListings) {
            other.add(path.dirname(inspected.video.path), outcome.name);
          }
          // eslint-disable-next-line eslint/no-await-in-loop -- see above
          const after = await inspect(mediaFileId, listings, preferences);
          if (after === null) {
            break;
          }
          inspected = after;
        } else if (isMiss(outcome)) {
          repository.recordMiss(mediaFileId, wish);
          if (outcome?.status === "writeFailed") {
            refusing.add(path.dirname(inspected.video.path));
            const stoppedBy = isStorageFull(outcome) ? "storage" : null;
            return { searched, downloaded, stoppedBy };
          }
        }
      }
    } catch (error) {
      if (!(error instanceof SubtitleProviderError)) {
        throw error;
      }
      logger.warn("subtitle search failed", { mediaFileId, kind: error.kind });
      return { searched, downloaded, stoppedBy: STOPPING.has(error.kind) ? error.kind : null };
    }
    return { searched, downloaded, stoppedBy: null };
  }

  /** Records what one file is missing and says whether a run can search it. */
  async function inspectOne(
    mediaFileId: number,
    listings: FolderListings,
  ): Promise<"unwritable" | "due" | null> {
    const inspected = await inspect(mediaFileId, listings, settings());
    if (inspected === null || inspected.missing.length === 0) {
      return null;
    }
    if (!(await isWritable(path.dirname(inspected.video.path)))) {
      return "unwritable";
    }
    return repository.dueSearches(mediaFileId).length > 0 ? "due" : null;
  }

  /**
   * Records what every file is missing. The ids of those due for a search come
   * never tried first, newest import first, then by the oldest attempt.
   */
  async function inspectAll(listings: FolderListings): Promise<{
    readonly checked: number;
    readonly unwritable: number;
    readonly due: readonly number[];
  }> {
    const due: { readonly id: number; readonly last: string }[] = [];
    let checked = 0;
    let unwritable = 0;
    for (const id of repository.listVideoIds()) {
      try {
        // eslint-disable-next-line eslint/no-await-in-loop, typescript/promise-function-async -- one file at a time through the queue
        const found = await queue.run(() => inspectOne(id, listings));
        if (found === "unwritable") {
          unwritable += 1;
        } else if (found === "due") {
          due.push({ id, last: repository.lastAttemptAt(id) ?? "" });
        }
      } catch (error) {
        logger.error("subtitle check failed", { mediaFileId: id, error });
      }
      if (queue.stopped()) {
        break;
      }
      checked += 1;
    }
    // A stable sort: the newest import stays first among equals.
    const ordered = due.toSorted((left, right) => left.last.localeCompare(right.last));
    return { checked, unwritable, due: ordered.map((entry) => entry.id) };
  }

  async function search(): Promise<RunStats> {
    if (settings().languages.length === 0) {
      return {
        filesChecked: 0,
        searched: 0,
        downloaded: 0,
        missing: 0,
        unwritable: 0,
        stoppedBy: null,
      };
    }
    const listings = createFolderListings();
    openListings.add(listings);
    let searched = 0;
    let downloaded = 0;
    let stoppedBy: string | null = null;
    const refusing = new Set<string>();
    try {
      const { checked, unwritable, due } = await inspectAll(listings);
      for (const id of due) {
        stoppedBy = stateReason();
        if (stoppedBy !== null || searched >= FILES_PER_RUN || queue.stopped()) {
          break;
        }
        try {
          // eslint-disable-next-line eslint/no-await-in-loop, typescript/promise-function-async -- one file at a time through the queue
          const result = await queue.run(() => searchFile(id, listings, refusing));
          searched += result?.searched === true ? 1 : 0;
          downloaded += result?.downloaded ?? 0;
          stoppedBy = result?.stoppedBy ?? null;
        } catch (error) {
          logger.error("subtitle search failed", { mediaFileId: id, error });
        }
        if (stoppedBy !== null) {
          break;
        }
      }
      return {
        filesChecked: checked,
        searched,
        downloaded,
        missing: queue.stopped() ? 0 : repository.countMissing(),
        unwritable,
        stoppedBy,
      };
    } finally {
      openListings.delete(listings);
    }
  }

  async function runSearch(): Promise<RunStats> {
    if (run !== null) {
      return run;
    }
    run = search();
    try {
      return await run;
    } finally {
      run = null;
    }
  }

  async function view(mediaFileId: number): Promise<VideoView | null> {
    const video = repository.findVideo(mediaFileId);
    if (video === null) {
      return null;
    }
    const preferences = settings();
    const configured = preferences.languages.length > 0;
    const examined = configured
      ? await examineVideo({
          repository,
          video,
          listings: createFolderListings(),
          useEmbedded: preferences.useEmbedded,
        })
      : null;
    const own: SubtitleFileRow[] = [];
    for (const row of configured ? repository.findSubtitleFiles(video.path) : []) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a video has few subtitles
      if ((await fileHash(row.path)) === row.sha256) {
        own.push(row);
      }
    }
    const last = searches.get(mediaFileId);
    const current = last !== undefined && examined !== null && isCurrent(last, video, examined);
    const results = current ? rank(video, last) : null;
    return {
      video,
      configured,
      onDisk: examined !== null,
      existing: examined?.existing ?? [],
      missing:
        examined !== null && isEligible(video)
          ? missingLanguages({
              wanted: preferences.languages,
              onlyFirst: preferences.onlyFirst,
              existing: examined.existing,
            })
          : [],
      own,
      results,
      staleResults: last !== undefined && examined !== null && !current,
      writable: await isWritable(path.dirname(video.path)),
      searchBlocked: examined === null ? null : searchBlocker(video, examined),
      // Read last: examining a changed file ends its wait.
      waitUntil: repository.waitUntil(mediaFileId),
    };
  }

  /** The video and what it has, for an action the admin asked for. */
  async function load(
    mediaFileId: number,
  ): Promise<{ readonly video: VideoFile; readonly examined: ExaminedVideo } | string> {
    const video = repository.findVideo(mediaFileId);
    const preferences = settings();
    if (video === null) {
      return "The file is no longer in the library.";
    }
    if (preferences.languages.length === 0) {
      return "Choose subtitle languages first.";
    }
    if (video.type === "series" && video.episodes.length === 0) {
      return "The file is not linked to an episode.";
    }
    const examined = await examineVideo({
      repository,
      video,
      listings: createFolderListings(),
      useEmbedded: preferences.useEmbedded,
    });
    return examined === null ? "The video is not on disk." : { video, examined };
  }

  async function manualSearch(mediaFileId: number): Promise<ActionResult> {
    const loaded = await load(mediaFileId);
    if (typeof loaded === "string") {
      return { ok: false, message: loaded };
    }
    const blocker = searchBlocker(loaded.video, loaded.examined);
    if (blocker !== null) {
      return { ok: false, message: blocker };
    }
    repository.clearWait(mediaFileId);
    const wishes = settings().languages;
    let candidates: SubtitleCandidate[];
    try {
      candidates = await askProvider(loaded.video, loaded.examined, wishes);
    } catch (error) {
      return failure(error);
    }
    const kept = { path: loaded.video.path, ...loaded.examined.stamp, wishes, candidates };
    searches.delete(mediaFileId);
    searches.set(mediaFileId, kept);
    if (searches.size > KEPT_SEARCHES) {
      searches.delete(searches.keys().next().value ?? mediaFileId);
    }
    const { length } = rank(loaded.video, kept);
    return {
      ok: true,
      message: length === 0 ? "No subtitles were found." : `Found ${length} subtitles.`,
    };
  }

  async function download(mediaFileId: number, key: string): Promise<ActionResult> {
    const loaded = await load(mediaFileId);
    if (typeof loaded === "string") {
      return { ok: false, message: loaded };
    }
    const last = searches.get(mediaFileId);
    if (last !== undefined && !isCurrent(last, loaded.video, loaded.examined)) {
      return { ok: false, message: "The file has changed since that search. Search again." };
    }
    const result =
      last === undefined
        ? undefined
        : rank(loaded.video, last).find((entry) => candidateKey(entry.choice.candidate) === key);
    if (result === undefined) {
      return { ok: false, message: GONE_RESULT };
    }
    repository.clearWait(mediaFileId);
    let outcome: DownloadOutcome;
    try {
      outcome = await downloadSubtitle(
        { repository, provider, logger },
        { ...loaded, ...result, settings: settings(), automatic: false },
      );
    } catch (error) {
      return failure(error);
    }
    if (outcome.status === "writeFailed") {
      repository.recordMiss(mediaFileId, result.wish);
    }
    if (outcome.status !== "written") {
      return { ok: false, message: OUTCOME_MESSAGES[outcome.status] };
    }
    for (const listings of openListings) {
      listings.add(path.dirname(loaded.video.path), outcome.name);
    }
    await inspect(mediaFileId, createFolderListings(), settings());
    return { ok: true, message: `Saved ${outcome.name}.` };
  }

  async function removeAndBlock(mediaFileId: number, subtitleId: number): Promise<ActionResult> {
    const video = repository.findVideo(mediaFileId);
    const row = repository
      .findSubtitleFiles(video?.path ?? "")
      .find((entry) => entry.id === subtitleId);
    if (video === null || row === undefined) {
      return { ok: false, message: "That subtitle is no longer listed." };
    }
    const hash = await fileHash(row.path);
    if (hash !== null && hash !== row.sha256) {
      return {
        ok: false,
        message: "The file was changed after Cevarr wrote it and was left in place.",
      };
    }
    await removeOwnFile({ repository, logger }, row);
    repository.block({
      provider: row.provider,
      fileId: row.providerFileId,
      releaseName: row.releaseName,
    });
    const entry = { ...row, itemId: video.itemId, mediaFileId };
    repository.addHistory({ ...entry, event: "removed" });
    repository.addHistory({ ...entry, event: "blocked" });
    await inspect(mediaFileId, createFolderListings(), settings());
    return { ok: true, message: "Subtitle removed and blocked." };
  }

  function allowAgain(mediaFileId: number, key: string): ActionResult {
    const candidate = searches
      .get(mediaFileId)
      ?.candidates.find((entry) => candidateKey(entry) === key);
    if (candidate === undefined) {
      return { ok: false, message: GONE_RESULT };
    }
    repository.unblock(candidate);
    return { ok: true, message: "Subtitle allowed again." };
  }

  /** A queued action of the admin, answered even when the queue has stopped. */
  async function queued(action: () => Promise<ActionResult>): Promise<ActionResult> {
    return (await queue.run(action)) ?? { ok: false, message: "Cevarr is shutting down." };
  }

  return {
    repository,
    settings,
    providerState: () => provider.state(),
    async testLogin(): Promise<ActionResult> {
      try {
        await provider.testLogin();
        return { ok: true, message: "OpenSubtitles accepted the account." };
      } catch (error) {
        return failure(error);
      }
    },
    importFinished({ itemId, mediaFileIds, removedPaths }): void {
      detach(
        queue.run(async () => {
          for (const videoPath of removedPaths) {
            // eslint-disable-next-line eslint/no-await-in-loop -- an import replaces few files
            await removeSubtitlesOf({ repository, logger }, { videoPath, itemId });
          }
          // A video replaced at the same path is not among the removed ones.
          for (const id of mediaFileIds) {
            const video = repository.findVideo(id);
            if (video !== null) {
              // eslint-disable-next-line eslint/no-await-in-loop -- one file at a time
              await removeSubtitlesOf(
                { repository, logger },
                { videoPath: video.path, itemId, writtenBy: video.importedAt },
              );
            }
          }
        }),
      );
      if (settings().languages.length > 0) {
        const refusing = new Set<string>();
        for (const id of mediaFileIds) {
          // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
          detach(queue.run(() => searchFile(id, createFolderListings(), refusing)));
        }
      }
    },
    mediaDeleted({ itemId, paths }): void {
      detach(
        queue.run(async () => {
          for (const videoPath of paths) {
            // eslint-disable-next-line eslint/no-await-in-loop -- one file at a time
            await removeSubtitlesOf({ repository, logger }, { videoPath, itemId });
          }
        }),
      );
    },
    runSearch,
    searchNow(): "started" | "running" {
      if (run !== null) {
        return "running";
      }
      detach(runSearch());
      return "started";
    },
    view,
    manualSearch,
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
    manualDownload: (mediaFileId, key) =>
      // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
      queued(() => download(mediaFileId, key)),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
    removeAndBlock: (mediaFileId, subtitleId) =>
      // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
      queued(() => removeAndBlock(mediaFileId, subtitleId)),
    allowAgain,
    setExcluded(mediaFileId, excluded): boolean {
      const video = repository.findVideo(mediaFileId);
      if (video !== null) {
        repository.setExcluded(video.itemId, excluded);
      }
      return video !== null;
    },
    async idle(): Promise<void> {
      if (run !== null) {
        await background(run);
      }
      await queue.idle();
    },
    // eslint-disable-next-line typescript/promise-function-async -- forwards to the queue
    stop: () => queue.stop(),
  };
}
