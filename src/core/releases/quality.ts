import type { Quality, QualityProfile } from "./types";
import { qualityKey } from "./parser";
import { LIBRARIES } from "../libraries";
import type { LibraryModule } from "../libraries";

const RESOLUTION_ORDER: readonly string[] = ["2160p", "1080p", "1080i", "720p", "576p", "480p"];

const SOURCE_ORDER: readonly string[] = [
  "REMUX",
  "BluRay",
  "WEB-DL",
  "WEB-Rip",
  "WEB",
  "HDTV",
  "HDTV-Rip",
  "DVDRip",
  "DVD",
];

const SOURCE_ALIASES: Record<string, string> = {
  bluray: "BluRay",
  bdrip: "BluRay",
  brrip: "BluRay",
  bdremux: "BluRay",
  remux: "REMUX",
  webdl: "WEB-DL",
  webrip: "WEB-Rip",
  hdtv: "HDTV",
  dvdrip: "DVDRip",
};

export function resolutionRank(resolution: string): number {
  const index = RESOLUTION_ORDER.indexOf(resolution);
  return index === -1 ? RESOLUTION_ORDER.length : index;
}

function sourceRank(source: string): number {
  const normalized = SOURCE_ALIASES[source.toLowerCase()] ?? source;
  const index = SOURCE_ORDER.indexOf(normalized);
  return index === -1 ? SOURCE_ORDER.length : index;
}

export function qualityRank(quality: Quality): number {
  return resolutionRank(quality.resolution) * 100 + sourceRank(quality.source);
}

/** Sources from best to worst for two files a profile's list cannot order. */
const HELD_SOURCES: readonly (readonly string[])[] = [
  ["REMUX"],
  ["BluRay"],
  ["WEB-DL", "WEB"],
  ["WEB-Rip"],
  ["HDTV"],
  ["DVD", "DVDRip"],
];

/** Where a video quality stands by resolution and then source, whatever a profile lists; lower is better. */
export function absoluteRank({ resolution, source }: Quality): number {
  const normalized = SOURCE_ALIASES[source.toLowerCase()] ?? source;
  const tier = HELD_SOURCES.findIndex((sources) => sources.includes(normalized));
  return resolutionRank(resolution) * 100 + (tier === -1 ? HELD_SOURCES.length : tier);
}

export function findQuality(profile: QualityProfile, quality: Quality): number {
  const key = qualityKey(quality);
  for (let index = 0; index < profile.qualities.length; index += 1) {
    const candidate = profile.qualities[index];
    if (candidate === undefined) {
      continue;
    }
    if (qualityKey(candidate) === key) {
      return index;
    }
  }
  return -1;
}

export function meetsCutoff(profile: QualityProfile, qualityIndex: number): boolean {
  return qualityIndex <= profile.cutoff;
}

/** Delay minutes configured for one ladder rung; 0 for missing/invalid entries. */
function qualityDelayFor(profile: QualityProfile, qualityIndex: number | null | undefined): number {
  if (qualityIndex === null || qualityIndex === undefined || qualityIndex < 0) {
    return 0;
  }
  const minutes = profile.qualityDelays[qualityIndex];
  return minutes !== undefined && Number.isFinite(minutes) && minutes > 0 ? Math.trunc(minutes) : 0;
}

/**
 * Effective stopgap delay for a below-cutoff release: the profile's per-rung
 * delay wins; a rung with 0 falls back to the global setting (0 = no wait).
 */
export function effectiveDelayMinutes(
  profile: QualityProfile,
  qualityIndex: number | null | undefined,
  globalDelayMinutes: number,
): number {
  const perRung = qualityDelayFor(profile, qualityIndex);
  if (perRung > 0) {
    return perRung;
  }
  return Number.isFinite(globalDelayMinutes) && globalDelayMinutes > 0
    ? Math.trunc(globalDelayMinutes)
    : 0;
}

/** The quality profile a library module uses until one is configured. */
export function defaultProfileFor(module: LibraryModule): QualityProfile {
  return {
    id: 0,
    mediaType: module,
    ...LIBRARIES[module].defaultQualityProfile,
    createdAt: new Date().toISOString(),
    formatScores: [],
  };
}

export function defaultTvProfile(): QualityProfile {
  return defaultProfileFor("tv");
}

export function defaultMovieProfile(): QualityProfile {
  return defaultProfileFor("movies");
}
