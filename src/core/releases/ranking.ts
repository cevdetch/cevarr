import type { ParsedRelease, RankedRelease, RankingOptions } from "./types";
import { releaseInfoHash } from "../downloads/info-hash";
import { releaseProtocol } from "../indexers/release-protocol";
import type { IndexerProtocol, Release } from "../indexers/types";
import { audioStanding } from "./audio-standing";
import { findQuality } from "./quality";
import { qualityName } from "./known-qualities";
import { parseReleaseFor, rulesFor } from "./rules";
import { scoreCustomFormats } from "./formats";
import type { FormatScoreResult } from "./formats";
import { hasSeveralLanguages } from "./release-audio";
import { NO_SIZE_LIMIT, sizeRefusal } from "./size-limits";

const REASON_BLOCKLISTED = "Blocked";
const REASON_BELOW_CUTOFF = "Below quality cutoff";
const REASON_LANGUAGE = "Language not allowed";
const REASON_NO_QUALITY = "No recognizable quality";

/** Where a value stands in a preference; one that is not in it comes last. */
function standing(preference: readonly string[], value: string | null): number {
  const index = value === null ? -1 : preference.indexOf(value);
  return index === -1 ? preference.length : index;
}

/** Most video without an HDR format in its name is SDR; HDR10+ plays as HDR10 too. */
function hdrStanding(preference: readonly string[], hdr: string | null): number {
  if (hdr === "HDR10+" && !preference.includes(hdr)) {
    return standing(preference, "HDR10");
  }
  return standing(preference, hdr ?? "SDR");
}

/** The name of a group can hold a hyphen, of which the parser reads only the end. */
function groupStanding(preference: readonly string[], { releaseGroup, title }: ParsedRelease): number {
  const own = releaseGroup?.toLowerCase();
  const name = title.toLowerCase();
  const index = preference.findIndex((group) => {
    const wanted = group.toLowerCase();
    return wanted === own || name.endsWith(`-${wanted}`);
  });
  return index === -1 ? preference.length : index;
}

/** A torrent that nobody seeds. A usenet post needs no seeders. */
function isDead(release: Release): boolean {
  return releaseProtocol(release) === "torrent" && release.seeders <= 0;
}

/** The preferred protocol first, and a torrent that nobody seeds after either. */
function protocolStanding(release: Release, preferred: IndexerProtocol): number {
  if (isDead(release)) {
    return 2;
  }
  return releaseProtocol(release) === preferred ? 0 : 1;
}

/** Compares by dual audio, then by the profile's groups, its HDR formats and its codecs. */
function comparePreferences(
  left: RankedRelease,
  right: RankedRelease,
  { preferDualAudio, preferredGroups, hdrPreference, codecPreference }: RankingOptions["profile"],
): number {
  if (!preferDualAudio && [preferredGroups, hdrPreference, codecPreference].every((list) => list.length === 0)) {
    return 0;
  }
  // A release that nobody seeds is not worth waiting for because of its group or codec.
  const leftDead = isDead(left.release);
  if (leftDead !== isDead(right.release)) {
    return leftDead ? 1 : -1;
  }
  const dualAudio = preferDualAudio
    ? Number(hasSeveralLanguages(right.parsed.audio)) - Number(hasSeveralLanguages(left.parsed.audio))
    : 0;
  return (
    dualAudio ||
    groupStanding(preferredGroups, left.parsed) - groupStanding(preferredGroups, right.parsed) ||
    hdrStanding(hdrPreference, left.parsed.hdr) - hdrStanding(hdrPreference, right.parsed.hdr) ||
    standing(codecPreference, left.parsed.codec) - standing(codecPreference, right.parsed.codec)
  );
}

interface Comparison extends RankingOptions {
  /** The list holds torrents and usenet posts, so that one goes before the other. */
  readonly mixed: boolean;
}

function compareRanked(left: RankedRelease, right: RankedRelease, options: Comparison): number {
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

  const preferred = comparePreferences(left, right, options.profile);
  if (preferred !== 0) {
    return preferred;
  }

  if (options.mixed) {
    const { preferredProtocol } = options;
    const byProtocol =
      protocolStanding(left.release, preferredProtocol) - protocolStanding(right.release, preferredProtocol);
    if (byProtocol !== 0) {
      return byProtocol;
    }
  }

  // Tie-break by indexer priority (higher number wins).
  const leftPriority = options.indexerPriority(left.release);
  const rightPriority = options.indexerPriority(right.release);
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
  const leftDate = left.release.publishDate === null ? 0 : new Date(left.release.publishDate).getTime();
  const rightDate = right.release.publishDate === null ? 0 : new Date(right.release.publishDate).getTime();
  if (leftDate !== rightDate) {
    return rightDate - leftDate;
  }

  // Tie-break by size (descending).
  return right.release.size - left.release.size;
}

function formatRefusal({ refusedBy }: FormatScoreResult): string | null {
  return refusedBy === null ? null : `Refused by the custom format "${refusedBy}"`;
}

function cutoffOrLanguage(meetsCutoff: boolean, audioFits: boolean): string | null {
  if (!meetsCutoff) {
    return REASON_BELOW_CUTOFF;
  }
  return audioFits ? null : REASON_LANGUAGE;
}

function rankRelease(release: Release, options: RankingOptions): RankedRelease {
  const {
    profile,
    originalLanguage,
    blocklistedTitles,
    blocklistedHashes = new Set<string>(),
    minutesOf = (): null => null,
  } = options;
  const parsed = parseReleaseFor(profile.mediaType, release.title, release);
  const quality = rulesFor(profile.mediaType).releaseQuality(parsed);
  const audio = audioStanding({ languages: profile.languages, original: originalLanguage }, parsed.audio);
  const formats = scoreCustomFormats(parsed, profile.formatScores, originalLanguage);
  let reason: string | null;
  let accepted = false;
  let meetsCutoff = false;
  let qualityIndex: number | null = null;
  const hash = releaseInfoHash(release);
  const blocklisted = blocklistedTitles.has(release.title) || (hash !== null && blocklistedHashes.has(hash));

  if (blocklisted) {
    reason = REASON_BLOCKLISTED;
  } else if (quality === null) {
    reason = REASON_NO_QUALITY;
  } else {
    qualityIndex = findQuality(profile, quality);
    meetsCutoff = qualityIndex !== -1 && qualityIndex <= profile.cutoff;
    // Before the cutoff: what is below it may still be taken when there is no file.
    reason =
      qualityIndex === -1
        ? `${qualityName(quality)} is not in the profile`
        : (sizeRefusal(
            { size: release.size, minutes: minutesOf(release.title) },
            profile.sizeLimits[qualityIndex] ?? NO_SIZE_LIMIT,
          ) ??
          formatRefusal(formats) ??
          cutoffOrLanguage(meetsCutoff, audio !== null));
    accepted = reason === null;
  }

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
    customFormatScore: formats.score,
    matchedFormats: formats.matched,
  };
}

export function rankReleases(releases: readonly Release[], options: RankingOptions): RankedRelease[] {
  const ranked = releases.map((release) => rankRelease(release, options));
  const mixed = new Set(releases.map((release) => releaseProtocol(release))).size > 1;
  return ranked.toSorted((left, right) => compareRanked(left, right, { ...options, mixed }));
}

export { REASON_BLOCKLISTED, REASON_BELOW_CUTOFF, REASON_LANGUAGE, REASON_NO_QUALITY };
