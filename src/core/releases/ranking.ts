import type { ParsedRelease, RankedRelease, RankingOptions } from "./types";
import type { Release } from "../indexers/types";
import { audioStanding } from "./audio-standing";
import { findQuality } from "./quality";
import { parseReleaseFor } from "./rules";
import { scoreCustomFormats } from "./formats";

const REASON_BLOCKLISTED = "Blocked";
const REASON_BELOW_CUTOFF = "Below quality cutoff";
const REASON_LANGUAGE = "Language not allowed";
const REASON_NO_QUALITY = "No recognizable quality";

function qualityOfParsed(parsed: ParsedRelease): { resolution: string; source: string } | null {
  if (parsed.resolution === null || parsed.source === null) {
    return null;
  }
  return { resolution: parsed.resolution, source: parsed.source };
}

function compareRanked(left: RankedRelease, right: RankedRelease, options: RankingOptions): number {
  // Accepted releases sort before rejected ones.
  if (left.accepted !== right.accepted) {
    return left.accepted ? -1 : 1;
  }

  // A better audio language outranks any quality.
  const leftAudio = left.audio?.best ?? Number.MAX_SAFE_INTEGER;
  const rightAudio = right.audio?.best ?? Number.MAX_SAFE_INTEGER;
  if (leftAudio !== rightAudio) {
    return leftAudio - rightAudio;
  }

  // Higher ladder position (lower qualityIndex) sorts first.
  if (left.qualityIndex !== null && right.qualityIndex !== null) {
    if (left.qualityIndex !== right.qualityIndex) {
      return left.qualityIndex - right.qualityIndex;
    }
  } else if (left.qualityIndex === null && right.qualityIndex !== null) {
    return 1;
  } else if (left.qualityIndex !== null && right.qualityIndex === null) {
    return -1;
  }

  // Tie-break by custom format score (descending).
  if (left.customFormatScore !== right.customFormatScore) {
    return right.customFormatScore - left.customFormatScore;
  }

  // Tie-break by indexer priority (higher number wins).
  const leftPriority = options.indexerPriority(left.release.indexer);
  const rightPriority = options.indexerPriority(right.release.indexer);
  if (leftPriority !== rightPriority) {
    return rightPriority - leftPriority;
  }

  // Tie-break by seeders (descending).
  if (left.release.seeders !== right.release.seeders) {
    return right.release.seeders - left.release.seeders;
  }

  // Tie-break by total peers (descending).
  if (left.release.peers !== right.release.peers) {
    return right.release.peers - left.release.peers;
  }

  // Tie-break by age (newer first).
  const leftDate =
    left.release.publishDate === null ? 0 : new Date(left.release.publishDate).getTime();
  const rightDate =
    right.release.publishDate === null ? 0 : new Date(right.release.publishDate).getTime();
  if (leftDate !== rightDate) {
    return rightDate - leftDate;
  }

  // Tie-break by size (descending).
  return right.release.size - left.release.size;
}

export function rankRelease(release: Release, options: RankingOptions): RankedRelease {
  const { profile, originalLanguage, blocklistedTitles } = options;
  const parsed = parseReleaseFor(profile.mediaType, release.title, release);
  const quality = qualityOfParsed(parsed);
  const audio = audioStanding(
    { languages: profile.languages, original: originalLanguage },
    parsed.audio,
  );
  let reason: string | null = null;
  let accepted = false;
  let meetsCutoff = false;
  let qualityIndex: number | null = null;
  const blocklisted = blocklistedTitles.has(release.title);

  if (blocklisted) {
    reason = REASON_BLOCKLISTED;
  } else if (quality === null) {
    reason = REASON_NO_QUALITY;
  } else {
    qualityIndex = findQuality(profile, quality);
    meetsCutoff = qualityIndex !== -1 && qualityIndex <= profile.cutoff;
    accepted = qualityIndex !== -1 && meetsCutoff && audio !== null;
    if (!accepted) {
      if (qualityIndex === -1) {
        reason = "Quality not in profile";
      } else if (!meetsCutoff) {
        reason = REASON_BELOW_CUTOFF;
      } else if (audio === null) {
        reason = REASON_LANGUAGE;
      }
    }
  }

  const formatResult = scoreCustomFormats(parsed, profile.formatScores);
  const turnedDownByProfile = reason === null ? null : "profile";

  return {
    release,
    parsed,
    quality,
    qualityIndex,
    audio,
    meetsCutoff,
    accepted,
    reason,
    refusal: blocklisted ? "blocklisted" : turnedDownByProfile,
    customFormatScore: formatResult.score,
    matchedFormats: formatResult.matched,
  };
}

export function rankReleases(
  releases: readonly Release[],
  options: RankingOptions,
): RankedRelease[] {
  const ranked = releases.map((release) => rankRelease(release, options));
  return ranked.toSorted((left, right) => compareRanked(left, right, options));
}

export { REASON_BLOCKLISTED, REASON_BELOW_CUTOFF, REASON_LANGUAGE, REASON_NO_QUALITY };
