/* eslint-disable import/max-dependencies -- the service joins the module's parts */
import type { Database } from "bun:sqlite";
import path from "node:path";
import type { Logger } from "../../core/logging";
import type { MetadataProvider } from "../../core/metadata/types";
import type { AppEvents, PublishEvent } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { downloadSubtitle } from "./download";
import type { DownloadOutcome } from "./download";
import { createFolderListings, examineVideo } from "./examine";
import type { ExaminedVideo, FolderListings, FoundSubtitle } from "./examine";
import { fileHash, isWritable } from "./files";
import { missingLanguages } from "./missing";
import type { OpenSubtitlesClient } from "./opensubtitles-types";
import { removeOwnFile, removeSubtitlesOf } from "./own-files";
import { SubtitleProviderError } from "./provider";
import type { SubtitleProvider } from "./provider";
import { createSerialQueue } from "./queue";
import { readReleaseFiles, RELEASE_SOURCE_ID, RELEASE_SOURCE_NAME } from "./release-files";
import type { ReleaseSubtitles } from "./release-files";
import { candidateKey, chooseSubtitles } from "./release-match";
import type { Choice } from "./release-match";
import { createSubtitleRepository } from "./repository";
import type { SubtitleFileRow, SubtitleRepository, VideoFile } from "./repository";
import { isReleaseEnabled, readSubtitleSettings } from "./settings";
import type { SubtitleSettings } from "./settings";
import { askSources, blockedReason, isUsable, sourceStatus } from "./sources";
import type { SourceAnswers, SourceStatus } from "./sources";
import { createTitleIds } from "./title-ids";
import type { SubtitleCandidate, SubtitleWish } from "./types";

/** Files searched in one run of the job; later runs continue. */
const FILES_PER_RUN = 100;
/** Download requests spent on one missing language in one run, in all. */
const DOWNLOADS_PER_WISH = 4;
/** Of those, the ones that may go to the account with a quota. */
const ACCOUNT_DOWNLOADS_PER_WISH = 2;
/** Write errors that every further file would meet too. */
const STORAGE_ERRORS = new Set(["ENOSPC", "EDQUOT", "EROFS"]);
/** Manual search results kept for the download buttons. */
const KEPT_SEARCHES = 20;
/** Failures after which asking again in the same run is pointless. */
/** A source that will deliver later, so what it might have is not yet a miss. */
const HOLDS_BACK_MISS = new Set(["quota", "rateLimited"]);

const STOPPING = new Set([
  "notConfigured",
  "credentials",
  "quota",
  "linkHost",
  "rateLimited",
  "unavailable",
  "blocked",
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
  /** Every source, in the order of preference. */
  readonly sources: () => readonly SourceStatus[];
  readonly testLogin: () => Promise<ActionResult>;
  readonly importFinished: (payload: AppEvents["import.finished"]) => void;
  readonly mediaDeleted: (payload: AppEvents["media.deleted"]) => void;
  /** Searches what is missing; a call during a run shares its result. */
  readonly runSearch: () => Promise<RunStats>;
  /** Starts a run without waiting for it. */
  readonly searchNow: () => "started" | "running";
  readonly view: (mediaFileId: number) => Promise<VideoView | null>;
  readonly manualSearch: (mediaFileId: number) => Promise<ActionResult>;
  /** With `replace`, the result takes the place of the subtitle Cevarr saved. */
  readonly manualDownload: (
    mediaFileId: number,
    key: string,
    replace?: boolean,
  ) => Promise<ActionResult>;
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
  /** OpenSubtitles, asked first. */
  readonly provider: OpenSubtitlesClient;
  /** The further sources, in the order of preference. */
  readonly sources?: readonly SubtitleProvider[];
  /** Where the ids of a title come from. */
  readonly metadata?: MetadataProvider | undefined;
  readonly now?: () => number;
  readonly publish?: PublishEvent | undefined;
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
  return searchId(video) === null && video.tvdbId === null && examined.probe.moviehash === null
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

/** Paused only until it delivers again, such as for a used up quota. */
function isHeld(source: SubtitleProvider): boolean {
  const state = source.state();
  return source.enabled() && state.status === "parked" && HOLDS_BACK_MISS.has(state.kind);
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

const OUTCOME_MESSAGES: Record<Exclude<DownloadOutcome["status"], "written" | "failed">, string> = {
  refused: "The downloaded file is not a usable subtitle. It has been blocked.",
  exists: "A subtitle file with this name already exists. Remove that file first.",
  ownExists: 'A subtitle file with this name already exists. Use "Replace" on a search result.',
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
  const sources: readonly SubtitleProvider[] = [provider, ...(options.sources ?? [])];
  const titleIds = createTitleIds({ db: options.db, metadata: options.metadata, now });
  /** A failed id lookup ends lookups until the next run, import or search. */
  let idLookupFailed = false;
  const openListings = new Set<FolderListings>();
  let run: Promise<RunStats> | null = null;

  const settings = (): SubtitleSettings => readSubtitleSettings(options.settings, logger);

  function sourceOf(id: string): SubtitleProvider {
    return sources.find((source) => source.id === id) ?? provider;
  }

  /**
   * Why a run ends after a file: every source that was usable for it has since
   * been paused, or failed in a way that asking again will not mend.
   */
  function endReason(
    usable: readonly SubtitleProvider[],
    failures: ReadonlyMap<string, SubtitleProviderError>,
  ): string | null {
    const ended = usable.every((source) => {
      const kind = failures.get(source.id)?.kind;
      return (kind !== undefined && STOPPING.has(kind)) || !isUsable(source);
    });
    if (!ended) {
      return null;
    }
    const [first] = usable;
    return blockedReason(sources) ?? failures.get(first?.id ?? "")?.kind ?? null;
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
    {
      wishes,
      asked,
    }: {
      readonly wishes: readonly SubtitleWish[];
      readonly asked: readonly SubtitleProvider[];
    },
  ): Promise<SourceAnswers> {
    const [first] = video.episodes;
    const tmdbId = searchId(video);
    const { ids, error } = await titleIds(video, !idLookupFailed);
    if (error !== null) {
      idLookupFailed = true;
      logger.warn("title ids could not be looked up", { itemId: video.itemId, error });
    }
    const answers = await askSources(
      asked,
      {
        tmdbId,
        episode: first === undefined ? null : { season: first.season, episode: first.episode },
        languages: [...new Set(wishes.map((wish) => wish.language))],
        moviehash: examined.probe.moviehash,
        title: video.title,
        year: video.year,
        ...ids,
      },
      logger,
    );
    if (tmdbId !== null) {
      return answers;
    }
    // Without a TMDB id only the hash says that an OpenSubtitles result is for this video.
    const candidates = answers.candidates.filter(
      (candidate) => candidate.provider !== provider.id || candidate.hashMatch,
    );
    return { ...answers, candidates };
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

  /**
   * Tries the automatic candidates of one wish until one is written. A source
   * that turns out paused is put in `failures` and its candidates are passed over.
   */
  async function fillWish(
    inspected: Inspected,
    { wish, sending }: { readonly wish: SubtitleWish; readonly sending?: () => void },
    {
      candidates,
      failures,
      from = sourceOf,
    }: {
      readonly candidates: readonly SubtitleCandidate[];
      readonly failures: Map<string, SubtitleProviderError>;
      /** Where the candidates are downloaded from. */
      readonly from?: (id: string) => SubtitleProvider;
    },
  ): Promise<DownloadOutcome | null> {
    let outcome: DownloadOutcome | null = null;
    let total = 0;
    let fromAccount = 0;
    for (const choice of choose(inspected, wish, candidates).filter((entry) => entry.automatic)) {
      const source = from(choice.candidate.provider);
      const account = source.id === provider.id;
      if (total >= DOWNLOADS_PER_WISH) {
        break;
      }
      if (failures.has(source.id) || (account && fromAccount >= ACCOUNT_DOWNLOADS_PER_WISH)) {
        continue;
      }
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- the next candidate is tried only when this one fails
        outcome = await downloadSubtitle(
          { repository, provider: source, logger },
          {
            ...inspected,
            wish,
            choice,
            settings: settings(),
            automatic: true,
            ...(sending === undefined ? {} : { sending }),
          },
        );
      } catch (error) {
        if (!(error instanceof SubtitleProviderError) || !STOPPING.has(error.kind)) {
          throw error;
        }
        logger.warn("subtitle source stopped delivering", { source: source.id, kind: error.kind });
        failures.set(source.id, error);
        continue;
      }
      total += 1;
      fromAccount += account ? 1 : 0;
      if (outcome.status !== "refused" && outcome.status !== "failed") {
        break;
      }
    }
    return outcome;
  }

  function publishChange(itemId: number, paths: readonly string[]): void {
    if (paths.length > 0) {
      options.publish?.("subtitles.changed", { itemId, paths });
    }
  }

  async function removeSubtitles(of: Parameters<typeof removeSubtitlesOf>[1]): Promise<void> {
    publishChange(of.itemId, await removeSubtitlesOf({ repository, logger }, of));
  }

  /** Tells running searches and other modules about a subtitle written beside a video. */
  function announce(video: VideoFile, name: string): void {
    publishChange(video.itemId, [path.join(path.dirname(video.path), name)]);
    for (const listings of openListings) {
      listings.add(path.dirname(video.path), name);
    }
  }

  /** Writes what the download itself brought for the missing languages of one file. */
  async function fillFromRelease(
    mediaFileId: number,
    release: ReleaseSubtitles,
    refusing: Set<string>,
  ): Promise<void> {
    const listings = createFolderListings();
    const preferences = settings();
    let inspected = await inspect(mediaFileId, listings, preferences);
    if (inspected === null || !(await isWritable(path.dirname(inspected.video.path)))) {
      return;
    }
    for (const wish of inspected.missing) {
      if (!inspected.missing.some((missing) => sameWish(missing, wish))) {
        continue;
      }
      // eslint-disable-next-line eslint/no-await-in-loop -- one file decides what the next wish still needs
      const outcome = await fillWish(
        inspected,
        { wish },
        { candidates: release.candidates, failures: new Map(), from: () => release.provider },
      );
      if (outcome?.status === "writeFailed") {
        repository.recordMiss(mediaFileId, wish);
        refusing.add(path.dirname(inspected.video.path));
        return;
      }
      if (outcome?.status === "written") {
        listings.add(path.dirname(inspected.video.path), outcome.name);
        announce(inspected.video, outcome.name);
        // eslint-disable-next-line eslint/no-await-in-loop -- see above
        const after = await inspect(mediaFileId, listings, preferences);
        if (after === null) {
          return;
        }
        inspected = after;
      }
    }
  }

  /**
   * Reads the subtitle files of an imported download, during the event that
   * announces it: the download may be removed right after.
   */
  function releaseSubtitles({
    sourcePath,
    sources: imported,
  }: AppEvents["import.finished"]): ReadonlyMap<number, ReleaseSubtitles> {
    const { languages } = settings();
    if (languages.length === 0 || !isReleaseEnabled(options.settings)) {
      return new Map();
    }
    const videos = imported.flatMap(({ mediaFileId, path: from }) => {
      const video = repository.findVideo(mediaFileId);
      return video === null
        ? []
        : [
            {
              mediaFileId,
              sourcePath: from,
              title: video.title,
              releaseName: video.releaseTitle ?? path.basename(video.path),
            },
          ];
    });
    try {
      return readReleaseFiles(sourcePath, { videos, languages, logger });
    } catch (error) {
      logger.warn("download could not be read for subtitles", { sourcePath, error });
      return new Map();
    }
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
    const blocked = blockedReason(sources);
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
    const usable = sources.filter((source) => isUsable(source));
    const held = sources.some((source) => isHeld(source));
    let failures = new Map<string, SubtitleProviderError>();
    try {
      const answers = await askProvider(inspected.video, inspected.examined, {
        wishes: due,
        asked: usable,
      });
      failures = new Map(answers.failures);
      for (const [source, error] of failures) {
        logger.warn("subtitle search failed", { mediaFileId, source, kind: error.kind });
      }
      searched = answers.answered > 0;
      // Whether a source that answered is still delivering, or one must be waited for.
      const holdsBackMiss = (): boolean =>
        held ||
        [...failures.values()].some((error) => HOLDS_BACK_MISS.has(error.kind)) ||
        failures.size - answers.failures.size >= answers.answered;
      // In the configured order of preference.
      for (const wish of preferences.languages.filter((entry) =>
        due.some((other) => sameWish(entry, other)),
      )) {
        if (!searched || !inspected.missing.some((missing) => sameWish(missing, wish))) {
          continue;
        }
        // eslint-disable-next-line eslint/no-await-in-loop -- one download decides what the next wish still needs
        const outcome = await fillWish(
          inspected,
          { wish, sending },
          {
            candidates: answers.candidates,
            failures,
          },
        );
        if (outcome?.status === "written") {
          downloaded += 1;
          repository.clearWait(mediaFileId);
          listings.add(path.dirname(inspected.video.path), outcome.name);
          announce(inspected.video, outcome.name);
          // eslint-disable-next-line eslint/no-await-in-loop -- see above
          const after = await inspect(mediaFileId, listings, preferences);
          if (after === null) {
            break;
          }
          inspected = after;
        } else if (isMiss(outcome)) {
          if (outcome?.status === "writeFailed" || !holdsBackMiss()) {
            repository.recordMiss(mediaFileId, wish);
          }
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
    return { searched, downloaded, stoppedBy: endReason(usable, failures) };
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
    idLookupFailed = false;
    const listings = createFolderListings();
    openListings.add(listings);
    let searched = 0;
    let downloaded = 0;
    let stoppedBy: string | null = null;
    const refusing = new Set<string>();
    try {
      const { checked, unwritable, due } = await inspectAll(listings);
      for (const id of due) {
        stoppedBy = blockedReason(sources);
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
    idLookupFailed = false;
    const enabled = sources.filter((source) => source.enabled());
    // With nothing enabled, OpenSubtitles says what it lacks.
    const { candidates, answered, failures } = await askProvider(loaded.video, loaded.examined, {
      wishes,
      asked: enabled.length > 0 ? enabled : [provider],
    });
    if (answered === 0) {
      const [first] = failures.values();
      return {
        ok: false,
        message: first?.message ?? "No enabled source can search for this file.",
      };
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
      message:
        length === 0
          ? "No subtitles were found."
          : `Found ${length} ${length === 1 ? "subtitle" : "subtitles"}.`,
    };
  }

  async function download(
    mediaFileId: number,
    key: string,
    replace: boolean,
  ): Promise<ActionResult> {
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
    const source = sourceOf(result.choice.candidate.provider);
    let outcome: DownloadOutcome;
    try {
      outcome = await downloadSubtitle(
        { repository, provider: source, logger },
        { ...loaded, ...result, settings: settings(), automatic: false, replace },
      );
    } catch (error) {
      return failure(error);
    }
    if (outcome.status === "writeFailed") {
      repository.recordMiss(mediaFileId, result.wish);
    }
    if (outcome.status === "failed") {
      return { ok: false, message: `${source.name} did not deliver this subtitle.` };
    }
    if (outcome.status !== "written") {
      return { ok: false, message: OUTCOME_MESSAGES[outcome.status] };
    }
    announce(loaded.video, outcome.name);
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
    if ((await removeOwnFile({ repository, logger }, row)) === "removed") {
      publishChange(video.itemId, [row.path]);
    }
    repository.block({
      provider: row.provider,
      fileId: row.providerFileId,
      releaseName: row.releaseName,
    });
    repository.addHistory({
      itemId: video.itemId,
      mediaFileId,
      event: "removed",
      language: row.language,
      variant: row.variant,
      releaseName: row.releaseName,
      provider: row.provider,
      providerFileId: row.providerFileId,
    });
    repository.addHistory({
      itemId: video.itemId,
      mediaFileId,
      event: "blocked",
      language: row.language,
      variant: row.variant,
      releaseName: row.releaseName,
      provider: row.provider,
      providerFileId: row.providerFileId,
    });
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
    sources: () => [
      {
        id: RELEASE_SOURCE_ID,
        name: RELEASE_SOURCE_NAME,
        enabled: isReleaseEnabled(options.settings),
        state: { status: "ready", remaining: null },
      },
      ...sources.map((source) => sourceStatus(source)),
    ],
    async testLogin(): Promise<ActionResult> {
      try {
        await provider.testLogin();
        return { ok: true, message: "OpenSubtitles accepted the account." };
      } catch (error) {
        return failure(error);
      }
    },
    importFinished(payload): void {
      const { itemId, mediaFileIds, removedPaths } = payload;
      const releases = releaseSubtitles(payload);
      detach(
        queue.run(async () => {
          for (const videoPath of removedPaths) {
            // eslint-disable-next-line eslint/no-await-in-loop -- an import replaces few files
            await removeSubtitles({ videoPath, itemId });
          }
          // A video replaced at the same path is not among the removed ones.
          for (const id of mediaFileIds) {
            const video = repository.findVideo(id);
            if (video !== null) {
              // eslint-disable-next-line eslint/no-await-in-loop -- one file at a time
              await removeSubtitles({ videoPath: video.path, itemId, writtenBy: video.importedAt });
            }
          }
        }),
      );
      if (settings().languages.length > 0) {
        idLookupFailed = false;
        const refusing = new Set<string>();
        for (const id of mediaFileIds) {
          const release = releases.get(id);
          if (release !== undefined) {
            // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
            detach(queue.run(() => fillFromRelease(id, release, refusing)));
          }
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
            await removeSubtitles({ videoPath, itemId });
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
    manualDownload: (mediaFileId, key, replace = false) =>
      // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
      queued(() => download(mediaFileId, key, replace)),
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
