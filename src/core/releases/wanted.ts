/* eslint-disable import/max-dependencies -- the rule draws on library, files, downloads and profiles */
import type { Database } from "bun:sqlite";
import path from "node:path";
import { todayFor } from "../day";
import { createDownloadRepository } from "../downloads/repository";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { createVersionsRepository } from "../library/versions";
import type { EpisodeRow, ItemRow, LibraryRepository } from "../library/repository";
import type { Logger } from "../logging";
import type { SettingsService } from "../settings";
import { filesStanding } from "./audio-standing";
import { countedIn, countedSeries, findNumbered, numberedEpisodes } from "./numbered-episodes";
import type { NumberedEpisode, NumberedSeries } from "./numbered-episodes";
import { qualityOf } from "./parser";
import { isUnstated } from "./video-file";
import { absoluteRank, findQuality, resolutionRank } from "./quality";
import { parseQualityFor, parseReleaseFor, rulesFor } from "./rules";
import type { Quality, QualityProfile, RankedRelease } from "./types";
import { versionProfile } from "./version-choice";
import { createReplacementRequestsRepository } from "./replacement-requests";

/**
 * Wanted: monitored and missing. Missing: aired or released, and without a
 * file. Downloading: a file it lacks is in flight. Available: has files, and
 * nothing it lacks is wanted. Upcoming: a movie or book that is not released yet
 * and has no file.
 */
export type ItemStatus = "available" | "downloading" | "wanted" | "missing" | "upcoming";

export interface ItemStanding {
  readonly status: ItemStatus;
  readonly missing: number;
  /** A monitored series that a file which cannot be placed keeps from being searched. */
  readonly stopped: boolean;
}

export interface StoppedSeries {
  readonly module: LibraryModule;
  readonly itemId: number;
  readonly title: string;
  /** The files that cannot be placed. */
  readonly files: readonly number[];
  /** Another version of the series is still searched for. */
  readonly partly: boolean;
}

/** A movie or album (episodeId null), or an episode. */
export interface MissingTarget {
  readonly itemId: number;
  readonly episodeId: number | null;
  /** The version of the item it is wanted for; null for the item's own. */
  readonly versionId: number | null;
}

export interface WantedOverview {
  readonly missing: readonly (MissingTarget & { readonly module: LibraryModule })[];
  /** The monitored series that have a file which cannot be placed, by title. */
  readonly stopped: readonly StoppedSeries[];
}

export interface GrabTarget extends MissingTarget {
  /** Ladder index of the current file, null when missing. */
  readonly upgradeFrom: number | null;
  /** Standing of its audio languages; null when missing or unknown. */
  readonly languageFrom: number | null;
  /** Set when an open "Get another release" request asks for any profile-passing release (Rule 17). */
  readonly replacement?: true;
}

/** Whether a release is worth replacing what the target has. */
export function improves(
  { qualityIndex, audio }: Pick<RankedRelease, "qualityIndex" | "audio">,
  { upgradeFrom, languageFrom, replacement }: GrabTarget,
  { cutoff }: QualityProfile,
): boolean {
  if (upgradeFrom === null || replacement === true) {
    return true;
  }
  // A language that is only possible is no reason: the file could turn out the same.
  const proven = audio?.proven ?? Number.POSITIVE_INFINITY;
  if (languageFrom !== null && proven < languageFrom) {
    return true;
  }
  return (
    (languageFrom === null || proven === languageFrom) &&
    upgradeFrom > cutoff &&
    (qualityIndex ?? upgradeFrom) < upgradeFrom
  );
}

/** A file on disk, or one that would replace it. */
export interface ComparedFile {
  readonly quality: string | null;
  readonly relativePath: string;
  /** As stored for a file: see FileAudio. */
  readonly language: string | null;
  /** The title of the release it comes from. */
  readonly releaseTitle: string | null;
  /** The name a file of an import arrived under, when it is to be renamed. */
  readonly fileName?: string;
}

/** What a file says of itself, and what the release it comes from says. */
function qualitiesSaid(
  { quality, relativePath, releaseTitle }: Omit<ComparedFile, "language">,
  profile: QualityProfile,
): { readonly own: Quality | null; readonly released: Quality | null } {
  const { mediaType } = profile;
  const named = parseReleaseFor(mediaType, path.basename(relativePath));
  const release = releaseTitle === null ? null : parseReleaseFor(mediaType, releaseTitle);
  const stored = quality === null ? qualityOf(named) : parseQualityFor(mediaType, quality);
  // Only a profile that lists a resolution without a source can judge a file by it.
  const own = stored !== null && isUnstated(stored) && findQuality(profile, stored) === -1 ? null : stored;
  const released = release === null ? null : qualityOf(release);
  if (own !== null || released !== null) {
    return { own, released };
  }
  // A profile that takes releases of a quality such as "1080p Unstated" knows their files too.
  const judged = rulesFor(mediaType).releaseQuality(release ?? named);
  return {
    own,
    released: judged !== null && findQuality(profile, judged) !== -1 ? judged : null,
  };
}

/**
 * Ladder indexes of what a file's quality and its release title say, -1 for
 * one outside the ladder; empty when neither is known.
 */
function ladderIndexes(file: Omit<ComparedFile, "language">, profile: QualityProfile): readonly number[] {
  const { own, released } = qualitiesSaid(file, profile);
  // The stored quality of audio and of books says what the file is; its title cannot know better.
  if (libraryFor(profile.mediaType).media !== "video" && own !== null) {
    return [findQuality(profile, own)];
  }
  return [own, released].flatMap((entry) => (entry === null ? [] : [findQuality(profile, entry)]));
}

/** A quality and its place in the profile's list, -1 outside it. */
interface Placed {
  readonly quality: Quality;
  readonly index: number;
}

/** Two listed qualities go by the list; otherwise resolution and then source decide. */
function isLower(left: Placed, right: Placed, profile: QualityProfile): boolean {
  if (left.index !== -1 && right.index !== -1) {
    return left.index > right.index;
  }
  if (libraryFor(profile.mediaType).media === "video") {
    return absoluteRank(left.quality) > absoluteRank(right.quality);
  }
  const { qualities } = rulesFor(profile.mediaType);
  const rank = ({ quality }: Placed): number => {
    const index = findQuality({ ...profile, qualities }, quality);
    return index === -1 ? qualities.length : index;
  };
  return rank(left) > rank(right);
}

/** The best of these; null when there are none. */
function bestOf(qualities: readonly Placed[], profile: QualityProfile): Placed | null {
  let kept: Placed | null = null;
  for (const next of qualities) {
    if (kept === null || isLower(kept, next, profile)) {
      kept = next;
    }
  }
  return kept;
}

/**
 * Whether there is some quality that a smaller share of the incoming tracks
 * reaches than of those on disk, as when the best or the worst track drops.
 */
function smallerShare(next: readonly Placed[], current: readonly Placed[], profile: QualityProfile): boolean {
  const reaching = (tracks: readonly Placed[], mark: Placed): number =>
    tracks.filter((track) => !isLower(track, mark, profile)).length;
  return current.some((mark) => reaching(next, mark) * current.length < reaching(current, mark) * next.length);
}

function onLadder(quality: Quality | null, profile: QualityProfile): Placed | null {
  return quality === null ? null : { quality, index: findQuality(profile, quality) };
}

/** The quality of a file on disk: the better of what it and its release say. */
function heldQuality(file: ComparedFile, profile: QualityProfile): Placed | null {
  const { own, released } = qualitiesSaid(file, profile);
  // The stored quality of audio and of books says what the file is; its title cannot know better.
  if (libraryFor(profile.mediaType).media !== "video" && own !== null) {
    return onLadder(own, profile);
  }
  const said = [own, released].flatMap((quality) => onLadder(quality, profile) ?? []);
  return bestOf(said, profile);
}

/**
 * The quality of a file of an import. The release is believed unless the file
 * names a lower resolution: what is inside often says WEB where the release
 * says WEB-DL.
 */
function arrivingQuality(file: ComparedFile, profile: QualityProfile): Placed | null {
  const { own, released } = qualitiesSaid(file, profile);
  if (libraryFor(profile.mediaType).media !== "video") {
    return onLadder(own ?? released, profile);
  }
  if (released === null) {
    return onLadder(own, profile);
  }
  const name = path.basename(file.fileName ?? file.relativePath);
  const resolution = own?.resolution ?? parseReleaseFor(profile.mediaType, name).resolution;
  const lower = resolution !== null && resolutionRank(resolution) > resolutionRank(released.resolution);
  return onLadder(lower ? (own ?? { resolution, source: released.source }) : released, profile);
}

/** Why a replacement loses something: it is worse, or its quality cannot be read. */
export type Loss = "worse" | "unread";

/**
 * What putting `next` in the place of `current` loses: a worse audio language,
 * or the same one in a lower quality, or a known quality for an unknown one.
 * Null when nothing is lost. A language that cannot be judged leaves only the
 * quality to compare.
 */
export function lossOf(
  next: readonly ComparedFile[],
  current: readonly ComparedFile[],
  { profile, original }: { readonly profile: QualityProfile; readonly original: string | null },
): Loss | null {
  if (next.length === 0 || current.length === 0) {
    return null;
  }
  const audio = libraryFor(profile.mediaType).media === "audio";
  // A file nothing can be told of, such as an extra, does not stand for the others.
  const known = current.flatMap((file) => heldQuality(file, profile) ?? []);
  // Nobody speaks on an album, and a book has its own language.
  const spoken = libraryFor(profile.mediaType).media === "video";
  const choice = { languages: spoken ? profile.languages : [], original };
  const standingOf = (files: readonly ComparedFile[]): number | null =>
    filesStanding(
      choice,
      files.map(({ language, relativePath, releaseTitle }) => ({
        language,
        name: path.basename(relativePath),
        releaseTitle,
      })),
    );
  // Tracks that cannot be read leave the language to the release, as when it was grabbed.
  const nextStanding = standingOf(
    next.map((file) => (file.releaseTitle === null ? file : { ...file, language: file.language ?? "" })),
  );
  // The language of a file counts whether or not its quality is known.
  const telling = current.filter((file) => heldQuality(file, profile) !== null || standingOf([file]) !== null);
  const currentStanding = standingOf(telling.length === 0 ? current : telling);
  if (nextStanding !== null && currentStanding !== null && nextStanding !== currentStanding) {
    return nextStanding > currentStanding ? "worse" : null;
  }
  if (known.length === 0) {
    return null;
  }
  const arriving = next.map((file) => arrivingQuality(file, profile));
  if (arriving.includes(null)) {
    return "unread";
  }
  const coming = arriving.flatMap((quality) => quality ?? []);
  if (audio) {
    return smallerShare(coming, known, profile) ? "worse" : null;
  }
  const after = bestOf(coming, profile);
  const before = bestOf(known, profile);
  return after !== null && before !== null && isLower(after, before, profile) ? "worse" : null;
}

export function isWorse(
  next: readonly ComparedFile[],
  current: readonly ComparedFile[],
  context: { readonly profile: QualityProfile; readonly original: string | null },
): boolean {
  return lossOf(next, current, context) !== null;
}

/** Where one episode or album stands against what is on disk. */
export type ReleaseState = "have" | "downloading" | "missing" | "upcoming";

export interface ReleaseStates {
  /** By episode id; an episode that cannot be judged is absent. */
  readonly episodes: ReadonlyMap<number, ReleaseState>;
  /** By item id, for items wanted as a whole. */
  readonly items: ReadonlyMap<number, ReleaseState>;
  /** By item id, the release date of items wanted as a whole; empty when unknown. */
  readonly releaseDates: ReadonlyMap<number, string>;
  /** Ids of the episodes that are monitored, with their season and series. */
  readonly watched: ReadonlySet<number>;
}

export interface SeriesFiles {
  /** File ids by episode id; a file that holds several episodes is under each. */
  readonly episodes: ReadonlyMap<number, readonly number[]>;
  /** The files that cannot be placed; while there are any, only linked episodes count. */
  readonly unplaced: readonly { readonly id: number; readonly relativePath: string }[];
  /** The files that were set to hold no episode. */
  readonly aside: readonly { readonly id: number; readonly relativePath: string }[];
}

/** What a download was for. */
export type DownloadScope =
  | { readonly kind: "item" | "series" }
  | { readonly kind: "season"; readonly season: number }
  | {
      readonly kind: "episodes";
      readonly episodes: readonly { readonly season: number; readonly episode: number }[];
    };

/** A download an item page has something to say about. */
export interface ItemDownload {
  readonly id: number;
  readonly downloadClientId: number | null;
  /** Null for the item's own version. */
  readonly versionId: number | null;
  readonly status: string;
  readonly releaseTitle: string;
  readonly progress: number;
  /** The stored error, or else the reason history has for the failure; may be empty. */
  readonly error: string;
  readonly scope: DownloadScope;
}

export interface Wanted {
  /**
   * What may be grabbed for one item: what is missing, and files below the cutoff
   * or not in the first audio language of the profile.
   */
  readonly targets: (itemId: number) => readonly GrabTarget[];
  /** Everything wanted that has no file, of one library or of all. */
  readonly missing: (module?: LibraryModule) => readonly MissingTarget[];
  readonly statuses: (itemIds: readonly number[]) => ReadonlyMap<number, ItemStatus>;
  /** The items whose own version is complete, also while a further version is still looked for. */
  readonly complete: (itemIds: readonly number[]) => ReadonlySet<number>;
  /** The status of each item with the number of episodes, or whole items, it is missing. */
  readonly standings: (itemIds: readonly number[]) => ReadonlyMap<number, ItemStanding>;
  /** What these libraries are missing and which series are stopped, read once for a page. */
  readonly overview: (modules: readonly LibraryModule[]) => WantedOverview;
  /**
   * State of every episode and whole item, monitored or not, as of the given day:
   * that of the items' own version, or of the one asked for.
   */
  readonly releaseStates: (itemIds: readonly number[], today: string, versionId?: number | null) => ReleaseStates;
  /** Which files each episode of a series has in its own version, or in the one asked for. */
  readonly seriesFiles: (itemId: number, versionId?: number | null) => SeriesFiles;
  /**
   * Downloads in flight, and failures that are still the latest word: nothing
   * newer was grabbed for the same thing and it is not on disk. Failures come
   * first, then the newest. An item without any is absent.
   */
  readonly downloads: (itemIds: readonly number[]) => ReadonlyMap<number, readonly ItemDownload[]>;
}

export const IN_FLIGHT_STATUSES = new Set(["grabbed", "downloading", "paused", "completed"]);

type Episode = NumberedEpisode & Pick<EpisodeRow, "airDate" | "runtime" | "monitored">;

export type Series = NumberedSeries<Episode>;

interface LibraryFile extends Pick<
  MediaFileRow,
  "id" | "relativePath" | "quality" | "language" | "sourceDownloadId" | "versionId"
> {
  readonly episodeIds: readonly number[];
  /** Set by hand: the name adds nothing to the links. */
  readonly episodesByHand: boolean;
}

type NamedFile = Pick<LibraryFile, "relativePath" | "episodeIds" | "episodesByHand">;

type InFlight = Pick<DownloadRow, "episodeId" | "releaseTitle" | "versionId">;

/** One version of an item with everything the rule looks at. */
interface LoadedVersion {
  readonly id: number;
  /** Null for the item's own version. */
  readonly versionId: number | null;
  readonly module: LibraryModule;
  readonly monitor: boolean;
  readonly originalLanguage: string | null;
  /** The day it comes out, or the year or month when no more is known; empty when unknown. */
  readonly releaseDate: string;
  readonly series: Series | null;
  readonly files: readonly LibraryFile[];
  /** Files of a series set to hold no episode; they count for nothing. */
  readonly aside: readonly LibraryFile[];
  readonly inFlight: readonly InFlight[];
}

/** The item's own version, with the further ones beside it. */
interface LoadedItem extends LoadedVersion {
  readonly versions: readonly LoadedVersion[];
}

function everyVersion(item: LoadedItem): readonly LoadedVersion[] {
  return [item, ...item.versions];
}

/** Whether the item is of the type its library holds. */
function belongsToLibrary({ module, type }: ItemRow): boolean {
  return isLibraryModule(module) && libraryFor(module).itemType === type;
}

/** Whether the item is wanted episode by episode. */
export function isByEpisode(item: ItemRow): boolean {
  return belongsToLibrary(item) && isLibraryModule(item.module) && libraryFor(item.module).wantedAs === "episodes";
}

/** Episodes a number names, read as library and as TVDB numbering, or as an absolute one without a season. */
function episodesNamed(series: Series, season: number | null, number: number): readonly Episode[] {
  if (season === null) {
    return series.episodes.filter((episode) => episode.absoluteNumber === number);
  }
  return series.episodes.filter(
    (episode) =>
      (series.seasonNumbers.get(episode.seasonId) === season && episode.episodeNumber === number) ||
      (episode.tvdbSeasonNumber === season && episode.tvdbEpisodeNumber === number),
  );
}

/** Episodes an unlinked file covers; null when it cannot be placed. */
function unlinkedEpisodes(file: Pick<NamedFile, "relativePath">, series: Series): readonly number[] | null {
  const named = numberedEpisodes(path.basename(file.relativePath), series.counted);
  // S00E00 is no episode: the file could be any of them.
  if (named?.season === 0 && named.episodes.includes(0)) {
    return null;
  }
  // Specials that match nothing are ignored.
  if (named?.season === 0 && named.episodes.length === 0) {
    return [];
  }
  if (named === null || named.episodes.length === 0) {
    return null;
  }
  const covered: number[] = [];
  for (const number of named.episodes) {
    const matches = episodesNamed(series, named.season, number);
    if (matches.length === 0 && named.season !== 0) {
      return null;
    }
    covered.push(...matches.map((episode) => episode.id));
  }
  return covered;
}

/** Further episodes named by a linked file that holds more than one. */
function extraEpisodes(file: NamedFile, series: Series): readonly number[] {
  const named = numberedEpisodes(path.basename(file.relativePath), series.counted);
  if (named === null || named.episodes.length < 2) {
    return [];
  }
  return named.episodes.flatMap((number) => episodesNamed(series, named.season, number).map((episode) => episode.id));
}

/** What the name adds to the links of a file; null when a file without links cannot be placed. */
function namedBeside(file: NamedFile, series: Series): readonly number[] | null {
  if (file.episodesByHand) {
    return [];
  }
  return file.episodeIds.length === 0 ? unlinkedEpisodes(file, series) : extraEpisodes(file, series);
}

/** The episodes a file holds, by its links and by what its name adds. */
export function fileEpisodes(file: NamedFile, series: Series): readonly number[] {
  return [...new Set([...file.episodeIds, ...(namedBeside(file, series) ?? [])])];
}

/** Whether a file was set to hold no episode, as an extra or a trailer is. */
function holdsNothing({ episodesByHand, episodeIds }: LibraryFile): boolean {
  return episodesByHand && episodeIds.length === 0;
}

export function loadSeries(library: LibraryRepository, itemId: number): Series {
  const seasons = library.findSeasonsBySeries(itemId);
  const item = library.findItemById(itemId);
  return {
    counted: item === null ? null : countedIn(library, item),
    episodes: library.findEpisodesBySeries(itemId),
    seasonNumbers: new Map(seasons.map((season) => [season.id, season.seasonNumber])),
  };
}

/** Episodes these downloads cover; null when the whole series is. */
export function coveredEpisodes(rows: readonly InFlight[], series: Series): ReadonlySet<number> | null {
  const { episodes, seasonNumbers } = series;
  const covered = new Set<number>();
  for (const row of rows) {
    const named = numberedEpisodes(row.releaseTitle, series.counted);
    if (row.episodeId !== null) {
      covered.add(row.episodeId);
    } else if (named === null) {
      return null;
    } else if (named.episodes.length === 0) {
      for (const episode of episodes) {
        if (seasonNumbers.get(episode.seasonId) === named.season || episode.tvdbSeasonNumber === named.season) {
          covered.add(episode.id);
        }
      }
    }
    for (const releaseEpisode of named?.episodes ?? []) {
      const episode = findNumbered(series, named?.season ?? null, releaseEpisode);
      if (episode !== null) {
        covered.add(episode.id);
      }
    }
  }
  return covered;
}

/** Whether any in-flight download covers an open replacement request (Rule 18). */
export function isReplacementDownloading(
  inFlight: readonly InFlight[],
  series: Series | null,
  request: { readonly episodeId: number | null; readonly versionId: number | null },
): boolean {
  return inFlight.some((row) => {
    if (row.versionId !== request.versionId) {
      return false;
    }
    if (request.episodeId === null || series === null) {
      return true;
    }
    const covered = coveredEpisodes([row], series);
    return covered === null || covered.has(request.episodeId);
  });
}

/** Whether another download in flight is for the same movie or episodes, in the same version. */
export function hasOtherDownloadInFlight(
  context: { readonly library: LibraryRepository; readonly downloads: DownloadRepository },
  download: DownloadRow,
): boolean {
  const { library, downloads } = context;
  const { itemId } = download;
  if (itemId === null) {
    return false;
  }
  const others = downloads
    .listDownloadsByItem(itemId)
    .filter(
      (row) => row.id !== download.id && row.versionId === download.versionId && IN_FLIGHT_STATUSES.has(row.status),
    );
  if (others.length === 0) {
    return false;
  }
  const item = library.findItemById(itemId);
  if (item === null || !isByEpisode(item)) {
    return true;
  }
  const series = loadSeries(library, itemId);
  const own = coveredEpisodes([download], series);
  const theirs = coveredEpisodes(others, series);
  return own === null || theirs === null || [...own].some((episodeId) => theirs.has(episodeId));
}

/** The files of a series by episode; the file that cannot be placed when there is one. */
function placeFiles(
  files: readonly LibraryFile[],
  series: Series,
):
  | {
      readonly linked: ReadonlyMap<number, readonly LibraryFile[]>;
      /** Episodes whose files must be kept. */
      readonly kept: ReadonlySet<number>;
    }
  | { readonly unplaced: readonly LibraryFile[] } {
  const linked = new Map<number, LibraryFile[]>();
  const kept = new Set<number>();
  for (const file of files) {
    const links = file.episodeIds;
    const others = namedBeside(file, series);
    if (others === null) {
      return { unplaced: files.filter((other) => namedBeside(other, series) === null) };
    }
    const covered = new Set([...links, ...others]);
    // An unlinked or multi-episode file counts as present and is never upgraded.
    const keep = links.length === 0 || covered.size > 1;
    for (const episodeId of covered) {
      linked.set(episodeId, [...(linked.get(episodeId) ?? []), file]);
      if (keep) {
        kept.add(episodeId);
      }
    }
  }
  return { linked, kept };
}

/** The files each episode has; only linked episodes count while a file cannot be placed. */
function heldFiles(
  files: readonly LibraryFile[],
  series: Series,
): {
  readonly byEpisode: ReadonlyMap<number, readonly LibraryFile[]>;
  readonly unplaced: readonly LibraryFile[];
} {
  const placed = placeFiles(files, series);
  if (!("unplaced" in placed)) {
    return { byEpisode: placed.linked, unplaced: [] };
  }
  const byEpisode = new Map<number, LibraryFile[]>();
  for (const file of files) {
    for (const episodeId of file.episodeIds) {
      byEpisode.set(episodeId, [...(byEpisode.get(episodeId) ?? []), file]);
    }
  }
  return { byEpisode, unplaced: placed.unplaced };
}

/** Where an item stands. An episode id is null for an item wanted as a whole. */
interface Standing {
  readonly missing: readonly (number | null)[];
  /** Whether a file the item lacks is in flight. */
  readonly arriving: boolean;
  /** Files a better release may replace. */
  readonly replaceable: ReadonlyMap<number | null, readonly LibraryFile[]>;
  /** The file that keeps a series from being judged. */
  readonly unplaced: LibraryFile | null;
}

const NOTHING: Standing = {
  missing: [],
  arriving: false,
  replaceable: new Map(),
  unplaced: null,
};

/** Whether it comes out after the given day; an unknown date does not count. */
function comesLater({ releaseDate }: LoadedVersion, today: string): boolean {
  return releaseDate > today.slice(0, releaseDate.length);
}

function standingOfWhole(item: LoadedVersion, today: string): Standing {
  const { files, inFlight, monitor, module } = item;
  if (inFlight.length > 0) {
    return { ...NOTHING, arriving: files.length === 0 };
  }
  // A movie that already has a file stays upgradeable, whatever its date says.
  // So does a book: the only date it can have is the year of the work.
  const waits = files.length === 0 || libraryFor(module).media === "audio";
  if (!monitor || (waits && comesLater(item, today))) {
    return NOTHING;
  }
  return files.length === 0 ? { ...NOTHING, missing: [null] } : { ...NOTHING, replaceable: new Map([[null, files]]) };
}

/** Whether the series and the episode are monitored; the season switch sets its episodes. */
function isWatched(item: LoadedVersion, _series: Series, episode: Episode): boolean {
  return item.monitor && episode.monitored;
}

function standingOfSeries(item: LoadedVersion, series: Series, today: string): Standing {
  const { files, inFlight } = item;
  const isAired = ({ airDate }: Episode): boolean => airDate !== null && airDate !== "" && airDate <= today;

  const placed = placeFiles(files, series);
  if ("unplaced" in placed) {
    return { ...NOTHING, unplaced: placed.unplaced[0] ?? null };
  }
  const { linked, kept } = placed;
  const busy = coveredEpisodes(inFlight, series);
  const missing: number[] = [];
  const replaceable = new Map<number | null, readonly LibraryFile[]>();
  let arriving = files.length === 0 && inFlight.length > 0;
  for (const episode of series.episodes) {
    const current = linked.get(episode.id);
    const aired = isAired(episode);
    if (busy === null || busy.has(episode.id)) {
      arriving ||= current === undefined && (busy !== null || aired);
    } else if (aired && isWatched(item, series, episode)) {
      if (current === undefined) {
        missing.push(episode.id);
      } else if (!kept.has(episode.id)) {
        replaceable.set(episode.id, current);
      }
    }
  }
  return { missing, arriving, replaceable, unplaced: null };
}

function isStopped(item: LoadedVersion, { unplaced }: Standing): boolean {
  return item.monitor && unplaced !== null;
}

function wholeState(item: LoadedVersion, today: string): ReleaseState {
  const { files, inFlight } = item;
  if (files.length > 0) {
    return "have";
  }
  if (inFlight.length > 0) {
    return "downloading";
  }
  return comesLater(item, today) ? "upcoming" : "missing";
}

function episodeStates(
  item: LoadedVersion,
  series: Series,
  today: string,
): readonly (readonly [number, ReleaseState])[] {
  const { byEpisode, unplaced } = heldFiles(item.files, series);
  const busy = coveredEpisodes(item.inFlight, series);
  return series.episodes.flatMap(({ id, airDate }): (readonly [number, ReleaseState])[] => {
    const aired = airDate !== null && airDate !== "" && airDate <= today;
    if (byEpisode.has(id)) {
      return [[id, "have"]];
    }
    if (busy === null ? aired : busy.has(id)) {
      return [[id, "downloading"]];
    }
    if (!aired) {
      return [[id, "upcoming"]];
    }
    // A file that names no known episode could be this one.
    return unplaced.length === 0 ? [[id, "missing"]] : [];
  });
}

/** Where an item stands with all its versions together. */
function statusOf(item: LoadedItem, standings: readonly Standing[], today: string): ItemStatus {
  if (standings.some(({ missing }) => missing.length > 0)) {
    return "wanted";
  }
  if (standings.some(({ arriving }) => arriving)) {
    return "downloading";
  }
  if (everyVersion(item).some(({ files }) => files.length > 0)) {
    return "available";
  }
  const unreleased = libraryFor(item.module).media !== "audio" && comesLater(item, today);
  return unreleased ? "upcoming" : "missing";
}

function groupBy<Row, Value>(
  rows: readonly Row[],
  key: (row: Row) => number,
  value: (row: Row) => Value,
): ReadonlyMap<number, readonly Value[]> {
  const groups = new Map<number, Value[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) {
      groups.set(key(row), [value(row)]);
    } else {
      group.push(value(row));
    }
  }
  return groups;
}

const LISTED = "(SELECT value FROM json_each(?))";

/** Loads items in a fixed number of queries, however many there are. */
function loadItems(db: Database, itemIds: readonly number[]): readonly LoadedItem[] {
  const ids = JSON.stringify(itemIds);
  const items = db
    .query<
      {
        id: number;
        module: string;
        type: string;
        title: string;
        year: number | null;
        monitor: number;
        originalLanguage: string | null;
        releaseDate: string | null;
      },
      [string]
    >(
      `SELECT i.id, i.module, i.type, i.title, i.year, i.monitor, i.original_language AS originalLanguage,
              COALESCE(a.release_date, m.release_date, CAST(b.first_published AS TEXT)) AS releaseDate
       FROM items i LEFT JOIN albums a ON a.item_id = i.id
       LEFT JOIN movies m ON m.item_id = i.id
       LEFT JOIN book_items bi ON bi.item_id = i.id
       LEFT JOIN books b ON b.id = bi.book_id
       WHERE i.id IN ${LISTED} ORDER BY i.id`,
    )
    .all(ids);
  const links = groupBy(
    db
      .query<{ fileId: number; episodeId: number }, [string]>(
        `SELECT ef.media_file_id AS fileId, ef.episode_id AS episodeId
         FROM media_files mf JOIN episode_files ef ON ef.media_file_id = mf.id
         WHERE mf.item_id IN ${LISTED} ORDER BY ef.episode_id`,
      )
      .all(ids),
    (row) => row.fileId,
    (row) => row.episodeId,
  );
  const files = groupBy(
    db
      .query<
        {
          id: number;
          itemId: number;
          relativePath: string;
          quality: string | null;
          language: string | null;
          sourceDownloadId: number | null;
          versionId: number | null;
          episodesByHand: number;
        },
        [string]
      >(
        `SELECT id, item_id AS itemId, relative_path AS relativePath, quality, language,
                source_download_id AS sourceDownloadId, version_id AS versionId,
                episodes_by_hand AS episodesByHand
         FROM media_files WHERE item_id IN ${LISTED} ORDER BY path`,
      )
      .all(ids),
    (row) => row.itemId,
    (row): LibraryFile => ({
      ...row,
      episodesByHand: row.episodesByHand !== 0,
      episodeIds: links.get(row.id) ?? [],
    }),
  );
  const inFlight = groupBy(
    db
      .query<InFlight & { itemId: number; status: string }, [string]>(
        `SELECT item_id AS itemId, episode_id AS episodeId, release_title AS releaseTitle, status,
                version_id AS versionId
         FROM downloads WHERE item_id IN ${LISTED}`,
      )
      .all(ids)
      .filter((row) => IN_FLIGHT_STATUSES.has(row.status)),
    (row) => row.itemId,
    (row): InFlight => row,
  );
  const versions = groupBy(
    createVersionsRepository(db).ofItems(itemIds),
    (version) => version.itemId,
    (version) => version,
  );
  const seasons = groupBy(
    db
      .query<{ id: number; seriesId: number; number: number; monitored: number }, [string]>(
        `SELECT id, series_id AS seriesId, season_number AS number, monitored
         FROM seasons WHERE series_id IN ${LISTED}`,
      )
      .all(ids),
    (row) => row.seriesId,
    (row) => row,
  );
  const episodes = groupBy(
    db
      .query<Omit<Episode, "monitored"> & { seriesId: number; monitored: number }, [string]>(
        `SELECT e.id, e.series_id AS seriesId, e.season_id AS seasonId,
                e.episode_number AS episodeNumber, e.absolute_number AS absoluteNumber,
                e.air_date AS airDate, e.runtime, e.monitored,
                e.tvdb_season_number AS tvdbSeasonNumber, e.tvdb_episode_number AS tvdbEpisodeNumber
         FROM episodes e JOIN seasons s ON s.id = e.season_id
         WHERE e.series_id IN ${LISTED}
         ORDER BY e.series_id, s.season_number, e.episode_number`,
      )
      .all(ids),
    (row) => row.seriesId,
    (row): Episode => ({ ...row, monitored: row.monitored !== 0 }),
  );

  const counted = items.filter((item) => countedSeries(item, []) !== null).map((item) => item.id);
  const titles = groupBy(
    db
      .query<{ itemId: number; title: string }, [string]>(
        `SELECT item_id AS itemId, title FROM item_titles WHERE item_id IN ${LISTED} ORDER BY rowid`,
      )
      .all(JSON.stringify(counted)),
    (row) => row.itemId,
    (row) => row.title,
  );

  return items.flatMap(({ id, module, type, title, year, monitor, originalLanguage, releaseDate }) => {
    if (!isLibraryModule(module) || libraryFor(module).itemType !== type) {
      return [];
    }
    const ofSeries = seasons.get(id) ?? [];
    const byEpisode = libraryFor(module).wantedAs === "episodes";
    const load = (versionId: number | null, monitored: boolean): LoadedVersion => {
      const ofVersion = (files.get(id) ?? []).filter((file) => file.versionId === versionId);
      return {
        id,
        versionId,
        module,
        monitor: monitor !== 0 && monitored,
        originalLanguage,
        releaseDate: releaseDate ?? "",
        series: byEpisode
          ? {
              counted: countedSeries({ module, title, year }, titles.get(id) ?? []),
              episodes: episodes.get(id) ?? [],
              seasonNumbers: new Map(ofSeries.map((season) => [season.id, season.number])),
            }
          : null,
        files: byEpisode ? ofVersion.filter((file) => !holdsNothing(file)) : ofVersion,
        aside: byEpisode ? ofVersion.filter((file) => holdsNothing(file)) : [],
        inFlight: (inFlight.get(id) ?? []).filter((row) => row.versionId === versionId),
      };
    };
    const further = libraryFor(module).keepsVersions ? (versions.get(id) ?? []) : [];
    return [{ ...load(null, true), versions: further.map((version) => load(version.id, version.monitor)) }];
  });
}

interface DownloadStanding extends InFlight {
  readonly id: number;
  readonly downloadClientId: number | null;
  readonly itemId: number;
  readonly status: string;
  readonly progress: number;
  readonly error: string;
}

function scopeOf(row: InFlight, series: Series | null): DownloadScope {
  if (series === null) {
    return { kind: "item" };
  }
  const named = row.episodeId === null ? numberedEpisodes(row.releaseTitle, series.counted) : null;
  if (named !== null && named.season !== null && named.episodes.length === 0) {
    return { kind: "season", season: named.season };
  }
  const covered = coveredEpisodes([row], series);
  if (covered === null || covered.size === 0) {
    return { kind: "series" };
  }
  return {
    kind: "episodes",
    episodes: series.episodes
      .filter(({ id }) => covered.has(id))
      .map(({ seasonId, episodeNumber }) => ({
        season: series.seasonNumbers.get(seasonId) ?? 0,
        episode: episodeNumber,
      })),
  };
}

/**
 * What each download of a library item is for, by download id, in a fixed
 * number of queries. A download without an item has no entry.
 */
export function downloadScopes(
  db: Database,
  rows: readonly (Omit<InFlight, "itemId"> & {
    readonly id: number;
    readonly itemId: number | null;
  })[],
): ReadonlyMap<number, DownloadScope> {
  const itemIds = new Set(rows.flatMap(({ itemId }) => (itemId === null ? [] : [itemId])));
  const series = new Map<number, LoadedItem["series"]>();
  for (const item of loadItems(db, [...itemIds])) {
    series.set(item.id, item.series);
  }
  return new Map(
    rows.flatMap((row) => (row.itemId === null ? [] : [[row.id, scopeOf(row, series.get(row.itemId) ?? null)]])),
  );
}

/** Whether nothing has answered a failure: a newer row, a download in flight or a file. */
function stillFailed(
  { files, series }: LoadedVersion,
  { failed, answers }: { readonly failed: DownloadStanding; readonly answers: readonly DownloadStanding[] },
  today: string,
): boolean {
  if (series === null) {
    return files.length === 0 && answers.length === 0;
  }
  const covered = coveredEpisodes([failed], series);
  if (covered?.size === 0) {
    return answers.every((row) => row.releaseTitle !== failed.releaseTitle);
  }
  // A release of a season or of the whole series holds only what had aired.
  const pack = scopeOf(failed, series).kind !== "episodes";
  const meant = series.episodes.filter(
    ({ id, airDate }) =>
      (covered === null || covered.has(id)) && (!pack || (airDate !== null && airDate !== "" && airDate <= today)),
  );
  const { byEpisode } = heldFiles(files, series);
  const since = coveredEpisodes(answers, series);
  return since !== null && meant.some(({ id }) => !byEpisode.has(id) && !since.has(id));
}

/** The downloads that matter for each item, in a fixed number of queries. */
function itemDownloads(
  { db, downloads }: { readonly db: Database; readonly downloads: DownloadRepository },
  itemIds: readonly number[],
  today: string,
): ReadonlyMap<number, readonly ItemDownload[]> {
  const rows = groupBy(
    db
      .query<DownloadStanding, [string]>(
        `SELECT id, item_id AS itemId, episode_id AS episodeId, release_title AS releaseTitle,
                version_id AS versionId, status, progress, COALESCE(error, '') AS error,
                download_client_id AS downloadClientId
         FROM downloads WHERE item_id IN ${LISTED} ORDER BY id DESC`,
      )
      .all(JSON.stringify(itemIds)),
    (row) => row.itemId,
    (row) => row,
  );
  const shown = loadItems(db, [...rows.keys()]).map((item) => {
    const ofItem = rows.get(item.id) ?? [];
    const relevant = ofItem.filter((row, index) =>
      row.status === "failed"
        ? stillFailed(
            everyVersion(item).find(({ versionId }) => versionId === row.versionId) ?? item,
            {
              failed: row,
              // A retry keeps the row, so one in flight can be older than the failure.
              answers: ofItem.filter(
                (other, at) =>
                  other.versionId === row.versionId && (at < index || IN_FLIGHT_STATUSES.has(other.status)),
              ),
            },
            today,
          )
        : IN_FLIGHT_STATUSES.has(row.status),
    );
    return {
      item,
      rows: relevant.toSorted((a, b) => Number(b.status === "failed") - Number(a.status === "failed")),
    };
  });
  const explained = new Map(
    downloads.withRecordedReasons(shown.flatMap(({ rows: ofItem }) => ofItem)).map((row) => [row.id, row.error]),
  );

  const byItem = new Map<number, readonly ItemDownload[]>();
  for (const { item, rows: ofItem } of shown) {
    if (ofItem.length === 0) {
      continue;
    }
    const entries: ItemDownload[] = [];
    for (const row of ofItem) {
      entries.push({
        id: row.id,
        status: row.status,
        downloadClientId: row.downloadClientId,
        versionId: row.versionId,
        releaseTitle: row.releaseTitle,
        progress: row.progress,
        error: explained.get(row.id) ?? row.error,
        scope: scopeOf(row, item.series),
      });
    }
    byItem.set(item.id, entries);
  }
  return byItem;
}

function isEligibleReplacement(
  req: { readonly episodeId: number | null; readonly versionId: number | null },
  state: {
    readonly series: Series | null;
    readonly versionsById: ReadonlyMap<number | null, LoadedVersion>;
    readonly standingsByVersion: ReadonlyMap<number | null, Standing>;
    readonly monitoredEpisodes: ReadonlySet<number> | null;
  },
): boolean {
  const version = state.versionsById.get(req.versionId);
  if (version === undefined || !version.monitor || state.standingsByVersion.get(req.versionId)?.unplaced !== null) {
    return false;
  }
  if (state.monitoredEpisodes !== null && (req.episodeId === null || !state.monitoredEpisodes.has(req.episodeId))) {
    return false;
  }
  return !isReplacementDownloading(version.inFlight, state.series, req);
}

/**
 * The one rule for what is wanted, for pages, bulk actions and the grab
 * decision. Calculated when asked, from files, downloads and air dates.
 */
export function createWanted(options: {
  readonly db: Database;
  /** Says which time zone today is the day of. */
  readonly settings: SettingsService;
  readonly now?: () => Date;
  readonly logger?: Logger;
}): Wanted {
  const { db, settings, logger } = options;
  const now = options.now ?? ((): Date => new Date());
  const downloads = createDownloadRepository(db);
  const reportedSeries = new Set<number>();

  function standing(item: LoadedVersion, today: string): Standing {
    const result = item.series === null ? standingOfWhole(item, today) : standingOfSeries(item, item.series, today);
    if (result.unplaced !== null && !reportedSeries.has(item.id)) {
      reportedSeries.add(item.id);
      logger?.info("series not wanted: a file names no known episode", {
        item: item.id,
        file: result.unplaced.relativePath,
      });
    }
    return result;
  }

  /** The files that keep versions of a series from being searched; null when there are none. */
  function stoppedBy(item: LoadedItem, today: string): Pick<StoppedSeries, "files" | "partly"> | null {
    const { series } = item;
    if (series === null) {
      return null;
    }
    const searched = everyVersion(item).filter(({ monitor }) => monitor);
    const stopped = searched.filter((version) => isStopped(version, standing(version, today)));
    return stopped.length === 0
      ? null
      : {
          files: stopped.flatMap(({ files }) => heldFiles(files, series).unplaced.map(({ id }) => id)),
          partly: stopped.length < searched.length,
        };
  }

  function standings(itemIds: readonly number[]): ReadonlyMap<number, ItemStanding> {
    const today = todayFor(settings, now());
    return new Map(
      loadItems(db, itemIds).map((item) => {
        const versions = everyVersion(item);
        const current = versions.map((version) => standing(version, today));
        return [
          item.id,
          {
            status: statusOf(item, current, today),
            missing: current.reduce((total, { missing }) => total + missing.length, 0),
            stopped: versions.some((version, index) => isStopped(version, current[index] ?? NOTHING)),
          },
        ];
      }),
    );
  }

  /**
   * Ladder index of a file: the better of its own quality and the one in its source
   * download's title; -1 when neither is known or either is outside the ladder.
   */
  function ladderIndex(file: LibraryFile, profile: QualityProfile): number {
    const source = file.sourceDownloadId === null ? null : downloads.findDownload(file.sourceDownloadId);
    const indexes = ladderIndexes({ ...file, releaseTitle: source?.releaseTitle ?? null }, profile);
    return indexes.length === 0 || indexes.includes(-1) ? -1 : Math.min(...indexes);
  }

  /** The target that replaces these files, or null when they must be kept. */
  function upgradeOf(
    { id: itemId, versionId, originalLanguage }: LoadedVersion,
    [episodeId, files]: readonly [number | null, readonly LibraryFile[]],
    profile: QualityProfile,
  ): GrabTarget | null {
    const indexes = files.map((file) => ladderIndex(file, profile));
    if (indexes.includes(-1)) {
      return null;
    }
    const upgradeFrom = Math.min(...indexes);
    const languageFrom = filesStanding(
      { languages: profile.languages, original: originalLanguage },
      files.map(({ language, relativePath, sourceDownloadId }) => ({
        language,
        name: path.basename(relativePath),
        releaseTitle:
          sourceDownloadId === null ? null : (downloads.findDownload(sourceDownloadId)?.releaseTitle ?? null),
      })),
    );
    return upgradeFrom > profile.cutoff || (languageFrom ?? 0) > 0
      ? { itemId, episodeId, versionId, upgradeFrom, languageFrom }
      : null;
  }

  /** What every version of an item is missing. */
  function missingOf(item: LoadedItem, today: string): readonly MissingTarget[] {
    return everyVersion(item).flatMap((version) =>
      standing(version, today).missing.map((episodeId) => ({
        itemId: item.id,
        episodeId,
        versionId: version.versionId,
      })),
    );
  }

  /** What may be grabbed for one version of an item. */
  function targetsOf(item: LoadedVersion, today: string, current = standing(item, today)): readonly GrabTarget[] {
    const { id: itemId, versionId } = item;
    const { missing, replaceable } = current;
    const profile = versionProfile(db, item, versionId);
    const upgrades = [...replaceable].flatMap((files) => upgradeOf(item, files, profile) ?? []);
    return [
      ...missing.map((episodeId) => ({ itemId, episodeId, versionId, upgradeFrom: null, languageFrom: null })),
      ...upgrades,
    ];
  }

  function withOpenReplacements(input: {
    readonly item: LoadedItem;
    readonly versions: readonly LoadedVersion[];
    readonly standingsByVersion: ReadonlyMap<number | null, Standing>;
    readonly base: readonly GrabTarget[];
  }): readonly GrabTarget[] {
    const { item, versions, standingsByVersion, base } = input;
    const open = createReplacementRequestsRepository(db).listForItem(item.id);
    if (open.length === 0) {
      return base;
    }
    const versionsById = new Map(versions.map((version) => [version.versionId, version]));
    const monitoredEpisodes =
      item.series === null
        ? null
        : new Set(item.series.episodes.filter((episode) => episode.monitored).map((episode) => episode.id));
    const state = { series: item.series, versionsById, standingsByVersion, monitoredEpisodes };
    const result = [...base];
    for (const req of open) {
      if (!isEligibleReplacement(req, state)) {
        continue;
      }
      const index = result.findIndex(
        (target) => target.episodeId === req.episodeId && target.versionId === req.versionId,
      );
      if (index !== -1 && result[index]?.upgradeFrom === null) {
        continue;
      }
      const replacement: GrabTarget = {
        itemId: item.id,
        episodeId: req.episodeId,
        versionId: req.versionId,
        upgradeFrom: null,
        languageFrom: null,
        replacement: true,
      };
      if (index === -1) {
        result.push(replacement);
      } else {
        result[index] = replacement;
      }
    }
    return result;
  }

  return {
    overview(modules): WantedOverview {
      const rows = db
        .query<{ id: number; title: string }, [string]>(
          `SELECT id, title FROM items WHERE monitor = 1 AND module IN ${LISTED}
           ORDER BY sort_title, id`,
        )
        .all(JSON.stringify(modules));
      const today = todayFor(settings, now());
      const missing: (MissingTarget & { readonly module: LibraryModule })[] = [];
      const stopped = new Map<number, Omit<StoppedSeries, "itemId" | "title">>();
      for (const item of loadItems(
        db,
        rows.map((row) => row.id),
      )) {
        const { id, module } = item;
        for (const target of missingOf(item, today)) {
          missing.push({ ...target, module });
        }
        const held = stoppedBy(item, today);
        if (held !== null) {
          stopped.set(id, { module, ...held });
        }
      }
      return {
        missing,
        stopped: rows.flatMap(({ id, title }) => {
          const held = stopped.get(id);
          return held === undefined ? [] : [{ itemId: id, title, ...held }];
        }),
      };
    },

    downloads: (itemIds) => itemDownloads({ db, downloads }, itemIds, todayFor(settings, now())),
    seriesFiles(itemId, versionId = null): SeriesFiles {
      const item = loadItems(db, [itemId])
        .flatMap((loaded) => everyVersion(loaded))
        .find((version) => version.versionId === versionId);
      if (item === undefined || item.series === null) {
        return { episodes: new Map(), unplaced: [], aside: [] };
      }
      const { byEpisode, unplaced } = heldFiles(item.files, item.series);
      return {
        episodes: new Map([...byEpisode].map(([episodeId, files]) => [episodeId, files.map((file) => file.id)])),
        unplaced: unplaced.map(({ id, relativePath }) => ({ id, relativePath })),
        aside: item.aside.map(({ id, relativePath }) => ({ id, relativePath })),
      };
    },

    targets(itemId): readonly GrabTarget[] {
      const [item] = loadItems(db, [itemId]);
      if (item === undefined || !item.monitor) {
        return [];
      }
      const today = todayFor(settings, now());
      const versions = everyVersion(item);
      const standingsByVersion = new Map(versions.map((version) => [version.versionId, standing(version, today)]));
      const base = versions.flatMap((version) => targetsOf(version, today, standingsByVersion.get(version.versionId)));
      return withOpenReplacements({ item, versions, standingsByVersion, base });
    },

    missing(module): readonly MissingTarget[] {
      const ids = db
        .query<{ id: number }, [string]>(`SELECT id FROM items WHERE monitor = 1 AND module IN ${LISTED}`)
        .all(JSON.stringify(module === undefined ? LIBRARY_MODULES : [module]))
        .map((row) => row.id);
      const today = todayFor(settings, now());
      return loadItems(db, ids).flatMap((item) => missingOf(item, today));
    },

    releaseStates(itemIds, today, versionId = null): ReleaseStates {
      const loaded = loadItems(db, itemIds).flatMap((item) =>
        everyVersion(item).filter((version) => version.versionId === versionId),
      );
      return {
        watched: new Set(
          loaded.flatMap((item) => {
            const { series } = item;
            return series === null
              ? []
              : series.episodes.filter((episode) => isWatched(item, series, episode)).map((episode) => episode.id);
          }),
        ),
        episodes: new Map(
          loaded.flatMap((item) => (item.series === null ? [] : episodeStates(item, item.series, today))),
        ),
        items: new Map(
          loaded.flatMap((item) => (item.series === null ? [[item.id, wholeState(item, today)] as const] : [])),
        ),
        releaseDates: new Map(loaded.map((item) => [item.id, item.releaseDate])),
      };
    },

    statuses(itemIds): ReadonlyMap<number, ItemStatus> {
      return new Map([...standings(itemIds)].map(([id, { status }]) => [id, status]));
    },

    complete(itemIds): ReadonlySet<number> {
      const today = todayFor(settings, now());
      const ready = loadItems(db, itemIds).filter((item) => {
        const { missing, arriving } = standing(item, today);
        return item.files.length > 0 && missing.length === 0 && !arriving;
      });
      return new Set(ready.map(({ id }) => id));
    },

    standings,
  };
}
