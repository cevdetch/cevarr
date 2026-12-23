import type { ItemRow, EpisodeRow } from "../library/repository";
import type { ParsedRelease } from "../releases/types";
import { translateEpisode } from "../metadata/mapping";
import { buildDestinationPath, renderName } from "./naming";
import type { ImportMode } from "./types";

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
}

export interface PlacementPlan {
  readonly placements: readonly Placement[];
}

interface PlanOptions {
  readonly candidates: readonly PlacementCandidate[];
  readonly item: ItemRow;
  readonly module: "movies" | "tv";
  readonly episodeId: number | null;
  readonly episodes: readonly EpisodeRow[];
  readonly seasonNumbers: ReadonlyMap<number, number>;
  readonly rootFolder: string;
  readonly mode: ImportMode;
  readonly template: string | null;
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

function qualityText(parsed: ParsedRelease): string | null {
  if (parsed.resolution === null || parsed.source === null) {
    return null;
  }
  return `${parsed.resolution} ${parsed.source}`;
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

  const quality = qualityText(best.parsed);
  const relative = renderName({
    item,
    module: "movies",
    quality,
    extension: extensionOf(best.name),
    template,
  });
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

function planTv(options: PlanOptions): Placement[] {
  const { candidates, item, episodeId, episodes, seasonNumbers, rootFolder, mode, template } =
    options;

  if (episodeId !== null) {
    // A single episode download: the feature file is that episode, named with
    // the episode's TMDB coordinates.
    const candidate = largestOf(candidates);
    if (candidate === null) {
      return [];
    }
    const known = episodes.find((episode) => episode.id === episodeId) ?? null;
    const knownSeasonNumber = known === null ? null : (seasonNumbers.get(known.seasonId) ?? null);
    const quality = qualityText(candidate.parsed);
    const relative = renderName({
      item,
      module: "tv",
      season: { seasonNumber: knownSeasonNumber ?? candidate.parsed.season ?? 0 },
      episode: {
        episodeNumber: known?.episodeNumber ?? candidate.parsed.episode ?? 0,
        title: known?.title ?? "",
      },
      quality,
      extension: extensionOf(candidate.name),
      template,
    });
    return [
      {
        sourcePath: candidate.path,
        destinationPath: buildDestinationPath(rootFolder, relative),
        relativePath: relative,
        mode,
        quality,
        episodeIds: [episodeId],
      },
    ];
  }

  // Season pack or unassigned TV download: group candidates by season, map to
  // episodes.
  const bySeason = new Map<number, PlacementCandidate[]>();
  const unassigned: PlacementCandidate[] = [];
  for (const candidate of candidates) {
    const season = candidate.parsed.season ?? null;
    const episode = candidate.parsed.episode ?? null;
    if (season === null || episode === null) {
      unassigned.push(candidate);
      continue;
    }
    const list = bySeason.get(season) ?? [];
    list.push(candidate);
    bySeason.set(season, list);
  }

  const placements: Placement[] = [];

  for (const candidate of unassigned) {
    const relative = renderName({
      item,
      module: "tv",
      quality: qualityText(candidate.parsed),
      extension: extensionOf(candidate.name),
      template,
    });
    const destination = buildDestinationPath(rootFolder, relative);
    placements.push({
      sourcePath: candidate.path,
      destinationPath: destination,
      relativePath: relative,
      mode,
      quality: qualityText(candidate.parsed),
      episodeIds: [],
    });
  }

  for (const [seasonNumber, seasonCandidates] of bySeason) {
    // A pack can carry one episode twice (original and proper); keep the
    // biggest copy, the other one stays where it is.
    const byEpisode = Map.groupBy(seasonCandidates, (candidate) => candidate.parsed.episode);
    const chosen = [...byEpisode.values()].map((copies) => largestOf(copies));
    for (const candidate of chosen) {
      if (candidate === null) {
        continue;
      }
      // Release filenames use TVDB numbering; translate to the mapped TMDB
      // episode so the file is named and linked with library coordinates.
      const mapped = translateEpisode({
        episodes,
        seasonNumbers,
        releaseSeason: seasonNumber,
        releaseEpisode: candidate.parsed.episode ?? 0,
      });
      const mappedSeasonNumber =
        mapped === null ? seasonNumber : (seasonNumbers.get(mapped.seasonId) ?? seasonNumber);
      const relative = renderName({
        item,
        module: "tv",
        season: { seasonNumber: mappedSeasonNumber },
        episode: {
          episodeNumber: mapped?.episodeNumber ?? candidate.parsed.episode ?? 0,
          title: mapped?.title ?? "",
        },
        quality: qualityText(candidate.parsed),
        extension: extensionOf(candidate.name),
        template,
      });
      const destination = buildDestinationPath(rootFolder, relative);
      placements.push({
        sourcePath: candidate.path,
        destinationPath: destination,
        relativePath: relative,
        mode,
        quality: qualityText(candidate.parsed),
        episodeIds: mapped === null ? [] : [mapped.id],
      });
    }
  }

  return placements;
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
