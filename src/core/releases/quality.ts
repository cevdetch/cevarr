import type { Quality, QualityProfile } from "./types";
import { qualityKey } from "./parser";
import { LIBRARIES } from "../libraries";
import type { LibraryModule } from "../libraries";
import { asUnstated } from "./books/quality";
import { asFlac } from "./music-quality";
import { PRE_RELEASE_SOURCES } from "./video-source";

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
  ["REMUX", "BR-DISK"],
  ["BluRay"],
  ["WEB-DL", "WEB"],
  ["WEB-Rip"],
  ["HDTV", "Raw-HD", "SDTV"],
  ["DVD", "DVDRip", "DVD-R"],
  ...PRE_RELEASE_SOURCES.map((source) => [source]),
];

/** Where a video quality stands by resolution and then source, whatever a profile lists; lower is better. */
export function absoluteRank({ resolution, source }: Quality): number {
  const normalized = SOURCE_ALIASES[source.toLowerCase()] ?? source;
  const tier = HELD_SOURCES.findIndex((sources) => sources.includes(normalized));
  return resolutionRank(resolution) * 100 + (tier === -1 ? HELD_SOURCES.length : tier);
}

/** The other name a quality goes by in a profile that does not list it. */
function counterpart({ resolution, source }: Quality): Quality | null {
  if (source === "WEB") {
    return { resolution, source: "WEB-DL" };
  }
  if (resolution !== "480p" && resolution !== "576p") {
    return asFlac({ resolution, source }) ?? asUnstated({ resolution, source });
  }
  if (source === "SDTV") {
    return { resolution, source: "HDTV" };
  }
  return source === "HDTV" ? { resolution, source: "SDTV" } : null;
}

/** The place of a quality in the profile's list, -1 outside it. */
export function findQuality({ qualities }: QualityProfile, quality: Quality): number {
  const placeOf = (wanted: Quality): number =>
    qualities.findIndex((candidate) => qualityKey(candidate) === qualityKey(wanted));
  const place = placeOf(quality);
  const other = place === -1 ? counterpart(quality) : null;
  return other === null ? place : placeOf(other);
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
  return Number.isFinite(globalDelayMinutes) && globalDelayMinutes > 0 ? Math.trunc(globalDelayMinutes) : 0;
}

/** The quality profile a library module uses until one is configured. */
export function defaultProfileFor(module: LibraryModule): QualityProfile {
  return {
    id: 0,
    mediaType: module,
    ...LIBRARIES[module].defaultQualityProfile,
    createdAt: new Date().toISOString(),
    sizeLimits: [],
    preferredGroups: [],
    preferDualAudio: false,
    formatScores: [],
  };
}

export function defaultTvProfile(): QualityProfile {
  return defaultProfileFor("tv");
}

export function defaultMovieProfile(): QualityProfile {
  return defaultProfileFor("movies");
}
