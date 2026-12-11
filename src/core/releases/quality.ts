import type { Quality, QualityProfile } from "./types";
import { qualityKey } from "./parser";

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

export function sourceRank(source: string): number {
  const normalized = SOURCE_ALIASES[source.toLowerCase()] ?? source;
  const index = SOURCE_ORDER.indexOf(normalized);
  return index === -1 ? SOURCE_ORDER.length : index;
}

export function qualityRank(quality: Quality): number {
  return resolutionRank(quality.resolution) * 100 + sourceRank(quality.source);
}

export function compareQuality(left: Quality, right: Quality): number {
  return qualityRank(left) - qualityRank(right);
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

export function codecPreferenceRank(profile: QualityProfile, codec: string | null): number {
  if (codec === null) {
    return profile.codecPreference.length;
  }
  const index = profile.codecPreference.indexOf(codec);
  return index === -1 ? profile.codecPreference.length : index;
}

export function hdrPreferenceRank(profile: QualityProfile, hdr: string | null): number {
  if (hdr === null) {
    return profile.hdrPreference.length;
  }
  const index = profile.hdrPreference.indexOf(hdr);
  return index === -1 ? profile.hdrPreference.length : index;
}

export function languageMatches(profile: QualityProfile, language: string | null): boolean {
  if (profile.languages.length === 0) {
    return true;
  }
  if (language === null) {
    return false;
  }
  return profile.languages.some((required) => required.toLowerCase() === language.toLowerCase());
}

export function defaultTvProfile(): QualityProfile {
  return {
    id: 0,
    name: "TV Standard",
    mediaType: "tv",
    qualities: [
      { resolution: "1080p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
      { resolution: "720p", source: "BluRay" },
      { resolution: "720p", source: "WEB-DL" },
    ],
    codecPreference: ["HEVC", "H.264"],
    hdrPreference: ["Dolby Vision", "HDR10", "HDR"],
    languages: [],
    cutoff: 1,
    createdAt: new Date().toISOString(),
    formatScores: [],
  };
}

export function defaultMovieProfile(): QualityProfile {
  return {
    id: 0,
    name: "Movie Standard",
    mediaType: "movies",
    qualities: [
      { resolution: "2160p", source: "BluRay" },
      { resolution: "2160p", source: "WEB-DL" },
      { resolution: "1080p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
    ],
    codecPreference: ["HEVC", "H.264"],
    hdrPreference: ["Dolby Vision", "HDR10+", "HDR10", "HDR"],
    languages: [],
    cutoff: 3,
    createdAt: new Date().toISOString(),
    formatScores: [],
  };
}
