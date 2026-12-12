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

function qualityText(parsed: ParsedRelease): string {
  if (parsed.resolution === null || parsed.source === null) {
    return "unknown";
  }
  return `${parsed.resolution} ${parsed.source}`;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1);
}

function planMovie(options: PlanOptions): Placement[] {
  const { candidates, item, mode, template, rootFolder } = options;

  // Pick the largest video file for a movie.
  let best: PlacementCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null || candidate.size > best.size) {
      best = candidate;
    }
  }
  if (best === null) {
    return [];
  }

  const relative = renderName({
    item,
    module: "movies",
    quality: qualityText(best.parsed),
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
      episodeIds: [],
    },
  ];
}

function planTv(options: PlanOptions): Placement[] {
  const { candidates, item, episodeId, episodes, seasonNumbers, rootFolder, mode, template } =
    options;

  if (episodeId !== null) {
    // A single episode download: link every candidate to that episode and
    // name the file with the episode's TMDB coordinates.
    const known = episodes.find((episode) => episode.id === episodeId) ?? null;
    const knownSeasonNumber = known === null ? null : (seasonNumbers.get(known.seasonId) ?? null);
    return candidates.map((candidate) => {
      const relative = renderName({
        item,
        module: "tv",
        season:
          knownSeasonNumber === null
            ? { seasonNumber: candidate.parsed.season ?? 0 }
            : { seasonNumber: knownSeasonNumber },
        episode: {
          episodeNumber: known?.episodeNumber ?? candidate.parsed.episode ?? 0,
          title: known?.title ?? "",
        },
        quality: qualityText(candidate.parsed),
        extension: extensionOf(candidate.name),
        template,
      });
      const destination = buildDestinationPath(rootFolder, relative);
      return {
        sourcePath: candidate.path,
        destinationPath: destination,
        relativePath: relative,
        mode,
        episodeIds: [episodeId],
      };
    });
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
      episodeIds: [],
    });
  }

  for (const [seasonNumber, seasonCandidates] of bySeason) {
    for (const candidate of seasonCandidates) {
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
