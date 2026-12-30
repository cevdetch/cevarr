import type { EpisodeRow, ItemRow } from "../library/repository";
import type { ParsedRelease } from "../releases/types";
import { qualityName } from "../releases/known-qualities";
import { findNumbered, numberedEpisodes } from "../releases/numbered-episodes";
import type { CountedSeries } from "../releases/numbered-episodes";
import { videoFileQuality } from "../releases/video-file";
import { buildDestinationPath, renderName, sanitizeComponent, withVersion } from "./naming";
import type { ImportMode } from "./types";
import type { LibraryModule } from "../libraries";

export interface PlacementCandidate {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly parsed: ParsedRelease;
  readonly season: number | null;
  readonly episode: number | null;
}

export interface Placement {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly relativePath: string;
  readonly mode: ImportMode;
  readonly quality: string | null;
  readonly episodeIds: readonly number[];
  /** Changes a copy before it is placed. Such a file is never linked. */
  readonly correct?: (copyPath: string) => Promise<void>;
}

/** A file written beside the placed ones, which the library does not list. */
export interface Sidecar {
  readonly destinationPath: string;
  readonly write: (tempPath: string) => Promise<void>;
}

export interface PlacementPlan {
  /** In place before the files are; an earlier one at the destination is replaced. */
  readonly sidecars?: readonly Sidecar[];
  /**
   * The last look before placing, with nothing awaited between. Throws when a file
   * must not be overwritten; returns the sidecar destinations to leave as they are.
   */
  readonly recheck?: () => ReadonlySet<string>;
  /** The folder that notes what is placed, so that a cut off import can be finished. */
  readonly journal?: string;
  /** Called after a failed import has removed its files. */
  readonly discard?: () => void;
  readonly placements: readonly Placement[];
  /** Stores what belongs to the new files, together with their rows. */
  readonly record?: (fileIds: ReadonlyMap<Placement, number>) => void;
  /** Runs once the files are in place; what it adds is not essential. */
  readonly finish?: () => Promise<void>;
}

interface PlanOptions {
  readonly candidates: readonly PlacementCandidate[];
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly episodeId: number | null;
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly counted: CountedSeries | null;
  readonly rootFolder: string;
  readonly mode: ImportMode;
  readonly template: string | null;
  readonly releaseTitle: string;
  /** The name of a further version, null for the item's own. */
  readonly version: string | null;
  /** Whether a file is already at a path. */
  readonly exists: (destination: string) => boolean;
}

/** The biggest file is the feature; anything beside it is a leftover. */
function largestOf(candidates: readonly PlacementCandidate[]): PlacementCandidate | null {
  let best: PlacementCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null || candidate.size > best.size) {
      best = candidate;
    }
  }
  return best;
}

function qualityText(parsed: ParsedRelease, releaseTitle: string): string | null {
  const quality = videoFileQuality(parsed, releaseTitle);
  return quality === null ? null : qualityName(quality);
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1);
}

function planMovie(options: PlanOptions): Placement[] {
  const { candidates, item, mode, template, rootFolder } = options;

  const best = largestOf(candidates);
  if (best === null) {
    return [];
  }

  const quality = qualityText(best.parsed, options.releaseTitle);
  const rendered = renderName({
    item,
    module: "movies",
    quality,
    extension: extensionOf(best.name),
    template,
  });
  const relative = withVersion(rendered, options.version);
  const destination = buildDestinationPath(rootFolder, relative);
  return [
    {
      sourcePath: best.path,
      destinationPath: destination,
      relativePath: relative,
      mode,
      quality,
      episodeIds: [],
    },
  ];
}

/** The library episodes a release or file name stands for, in order. */
function mappedEpisodes(name: string, options: PlanOptions): EpisodeRow[] {
  const { seasonNumbers } = options;
  const named = numberedEpisodes(name, options.counted);
  const mapped = new Map<number, EpisodeRow>();
  // Release filenames use TVDB numbering; translate to the mapped TMDB episode
  // so the file is named and linked with library coordinates.
  for (const releaseEpisode of named?.episodes ?? []) {
    const episode = findNumbered(options, named?.season ?? null, releaseEpisode);
    if (episode !== null) {
      mapped.set(episode.id, episode);
    }
  }
  const seasonOf = (episode: EpisodeRow): number => seasonNumbers.get(episode.seasonId) ?? 0;
  return [...mapped.values()].toSorted(
    (left, right) => seasonOf(left) - seasonOf(right) || left.episodeNumber - right.episodeNumber,
  );
}

/** One file holding the given episodes, named by the first or by their run. */
function episodePlacement(
  candidate: PlacementCandidate,
  linked: readonly [EpisodeRow, ...EpisodeRow[]],
  options: PlanOptions,
): Placement {
  const { item, seasonNumbers, rootFolder, mode, template } = options;
  const [first] = linked;
  const last = linked.at(-1) ?? first;
  const isRun =
    linked.length > 1 &&
    linked.every(
      (episode, index) => episode.seasonId === first.seasonId && episode.episodeNumber === first.episodeNumber + index,
    );
  const quality = qualityText(candidate.parsed, options.releaseTitle);
  const rendered = renderName({
    item,
    module: options.module,
    season: { seasonNumber: seasonNumbers.get(first.seasonId) ?? candidate.parsed.season ?? 0 },
    episode: {
      episodeNumber: first.episodeNumber,
      ...(isRun ? { lastEpisodeNumber: last.episodeNumber } : {}),
      title: first.title ?? "",
    },
    quality,
    extension: extensionOf(candidate.name),
    template,
  });
  const relative = withVersion(rendered, options.version);
  return {
    sourcePath: candidate.path,
    destinationPath: buildDestinationPath(rootFolder, relative),
    relativePath: relative,
    mode,
    quality,
    episodeIds: linked.map((episode) => episode.id),
  };
}

/**
 * A file no episode could be told for keeps its own name in the series folder,
 * numbered when that name is in use.
 */
function unplacedPlacement(candidate: PlacementCandidate, taken: ReadonlySet<string>, options: PlanOptions): Placement {
  const { item, rootFolder, mode, exists } = options;
  const folder = sanitizeComponent(item.title);
  const name = sanitizeComponent(candidate.name);
  const dot = name.lastIndexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const suffix = dot === -1 ? "" : name.slice(dot);
  let relative = `${folder}/${name}`;
  let destination = buildDestinationPath(rootFolder, relative);
  for (let copy = 2; taken.has(destination) || exists(destination); copy += 1) {
    relative = `${folder}/${stem} (${String(copy)})${suffix}`;
    destination = buildDestinationPath(rootFolder, relative);
  }
  return {
    sourcePath: candidate.path,
    destinationPath: destination,
    relativePath: relative,
    mode,
    quality: qualityText(candidate.parsed, options.releaseTitle),
    episodeIds: [],
  };
}

/** Places the files left over after the episodes, none over another. */
function withUnplaced(
  placed: readonly Placement[],
  unplaced: readonly PlacementCandidate[],
  options: PlanOptions,
): Placement[] {
  const placements = [...placed];
  const taken = new Set(placed.map((placement) => placement.destinationPath));
  for (const candidate of unplaced) {
    const placement = unplacedPlacement(candidate, taken, options);
    taken.add(placement.destinationPath);
    placements.push(placement);
  }
  return placements;
}

/**
 * A single episode download: the feature file is that episode, plus any others
 * its name (or else the release title) says it holds along with it.
 */
function planEpisode(options: PlanOptions, episodeId: number): Placement[] {
  const { candidates, episodes, releaseTitle } = options;
  const candidate = largestOf(candidates);
  if (candidate === null) {
    return [];
  }
  const namedByFile = (numberedEpisodes(candidate.name, options.counted)?.episodes.length ?? 0) > 0;
  const mapped = mappedEpisodes(namedByFile ? candidate.name : releaseTitle, options);
  const [first, ...rest] = mapped.some((episode) => episode.id === episodeId)
    ? mapped
    : episodes.filter((episode) => episode.id === episodeId);
  return first === undefined
    ? withUnplaced([], [candidate], options)
    : [episodePlacement(candidate, [first, ...rest], options)];
}

/** A season pack or unassigned TV download: each file by its own name. */
function planPack(options: PlanOptions): Placement[] {
  const byEpisodes = new Map<string, { linked: [EpisodeRow, ...EpisodeRow[]]; copies: PlacementCandidate[] }>();
  const unplaced: PlacementCandidate[] = [];
  for (const candidate of options.candidates) {
    const [first, ...rest] = mappedEpisodes(candidate.name, options);
    if (first === undefined) {
      unplaced.push(candidate);
      continue;
    }
    const linked: [EpisodeRow, ...EpisodeRow[]] = [first, ...rest];
    const key = linked.map((episode) => episode.id).join(",");
    const group = byEpisodes.get(key) ?? { linked, copies: [] };
    group.copies.push(candidate);
    byEpisodes.set(key, group);
  }

  // A pack can carry one episode twice (original and proper); keep the biggest
  // copy, the other one stays where it is.
  const placed: Placement[] = [];
  for (const { linked, copies } of byEpisodes.values()) {
    const best = largestOf(copies);
    if (best !== null) {
      placed.push(episodePlacement(best, linked, options));
    }
  }
  return withUnplaced(placed, unplaced, options);
}

function planTv(options: PlanOptions): Placement[] {
  const { episodeId } = options;
  return episodeId === null ? planPack(options) : planEpisode(options, episodeId);
}

/**
 * Pure planning: decide which source files go where, under what names, and
 * which library episodes they link to. No filesystem or database access —
 * the result is a data structure the executor can act on.
 */
export function planPlacements(options: PlanOptions): PlacementPlan {
  if (options.module === "movies") {
    return { placements: planMovie(options) };
  }
  return { placements: planTv(options) };
}
