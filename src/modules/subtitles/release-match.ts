import { parseRelease } from "../../core";
import type { ParsedRelease } from "../../core";
import { languageMeets, toLanguageCode } from "../../core/languages";
import type { SubtitleVariant } from "../../core/matroska";
import type { SubtitleCandidate, SubtitleMatchLevel, SubtitleWish } from "./types";

export type RejectReason =
  | "language"
  | "blocklisted"
  | "aiTranslated"
  | "machineTranslated"
  | "multipleFiles"
  | "episode"
  | "forced"
  | "notForced"
  | "notHearingImpaired";

/** Why a candidate would not be downloaded automatically. */
export type ChoiceReason = RejectReason | "needsHash" | "belowMinimumMatch";

export interface ChoiceContext {
  readonly wish: SubtitleWish;
  /** The requested episode; null for movies. */
  readonly season: number | null;
  readonly episode: number | null;
  /** The source download's title, else the video's file name. */
  readonly videoRelease: string;
  /** Keys from `candidateKey`. */
  readonly blocklisted: ReadonlySet<string>;
  readonly minimumMatch: SubtitleMatchLevel;
  /** The file holds several episodes, or its numbering differs from the provider's. */
  readonly requireHash: boolean;
}

export interface Choice {
  readonly candidate: SubtitleCandidate;
  readonly level: SubtitleMatchLevel;
  /** Null when the candidate may be downloaded automatically. */
  readonly reason: ChoiceReason | null;
  readonly automatic: boolean;
}

const LEVEL_RANK: Record<SubtitleMatchLevel, number> = { hash: 2, source: 1, any: 0 };
/** Which source comes first among otherwise equal candidates. */
const PROVIDER_ORDER = ["opensubtitles", "gestdown", "subf2m"];

export function candidateKey({
  provider,
  fileId,
}: {
  readonly provider: string;
  readonly fileId: string;
}): string {
  return `${provider}:${fileId}`;
}

/** A trailing extension would hide the release group. */
function parseName(name: string): ParsedRelease {
  return parseRelease(name.replace(/\.(?:mkv|mp4|avi|mov|wmv|m4v|ts|mpg|mpeg|webm|srt)$/iu, ""));
}

function differs(found: number | null, requested: number | null): boolean {
  return found !== null && requested !== null && found !== requested;
}

export function rejectReason(
  candidate: SubtitleCandidate,
  { wish, season, episode, blocklisted }: ChoiceContext,
): RejectReason | null {
  const language = toLanguageCode(candidate.language);
  if (language === null || !languageMeets(language, wish.language)) {
    return "language";
  }
  if (blocklisted.has(candidateKey(candidate))) {
    return "blocklisted";
  }
  if (candidate.aiTranslated) {
    return "aiTranslated";
  }
  if (candidate.machineTranslated) {
    return "machineTranslated";
  }
  if (candidate.fileCount > 1) {
    return "multipleFiles";
  }
  if (differs(candidate.season, season) || differs(candidate.episode, episode)) {
    return "episode";
  }
  if (candidate.forced !== (wish.variant === "forced")) {
    return candidate.forced ? "forced" : "notForced";
  }
  return wish.variant === "sdh" && !candidate.hearingImpaired ? "notHearingImpaired" : null;
}

const WEB_SOURCES = new Set(["WEB-DL", "WEB-Rip"]);

/** A plain WEB tag does not say which of the two web sources it is, so it counts as either. */
function sameSource(left: string | null, right: string | null): boolean {
  if (left === null || right === null) {
    return false;
  }
  return (
    left === right ||
    (left === "WEB" && WEB_SOURCES.has(right)) ||
    (right === "WEB" && WEB_SOURCES.has(left))
  );
}

/** Whether the text holds the release group as a whole word. */
function namesGroup(text: string, group: string | null): boolean {
  // A group is letters and digits only, so it needs no escaping.
  return group !== null && new RegExp(`(?<![\\p{L}\\d])${group}(?![\\p{L}\\d])`, "iu").test(text);
}

export function matchLevel(candidate: SubtitleCandidate, videoRelease: string): SubtitleMatchLevel {
  if (candidate.hashMatch) {
    return "hash";
  }
  const release = parseName(candidate.releaseName);
  const video = parseName(videoRelease);
  if (sameSource(release.source, video.source)) {
    return "source";
  }
  return release.source === null && namesGroup(candidate.releaseName, video.releaseGroup)
    ? "source"
    : "any";
}

function sameText(left: string | null, right: string | null): boolean {
  return left !== null && left.toLowerCase() === right?.toLowerCase();
}

/** The properties that order candidates, most significant first; higher is better. */
function scores(candidate: SubtitleCandidate, context: ChoiceContext): number[] {
  const video = parseName(context.videoRelease);
  const release = parseName(candidate.releaseName);
  return [
    LEVEL_RANK[matchLevel(candidate, context.videoRelease)],
    Number(context.wish.variant === "normal" && !candidate.hearingImpaired),
    Number(sameText(release.releaseGroup, video.releaseGroup)),
    Number(sameText(release.resolution, video.resolution)),
    -PROVIDER_ORDER.indexOf(candidate.provider),
    candidate.downloadCount,
  ];
}

/** Higher first. */
function compareScores(left: readonly number[], right: readonly number[]): number {
  const index = left.findIndex((score, position) => score !== right[position]);
  return index === -1 ? 0 : (right[index] ?? 0) - (left[index] ?? 0);
}

/** The candidate under the release name that fits the video best. */
function bestRelease(candidate: SubtitleCandidate, context: ChoiceContext): SubtitleCandidate {
  const [best] = (candidate.releaseNames ?? [])
    .map((releaseName) => {
      const named = { ...candidate, releaseName };
      return { named, order: scores(named, context) };
    })
    .toSorted((left, right) => compareScores(left.order, right.order));
  return best?.named ?? candidate;
}

/**
 * Every candidate of the wanted language, best first, each with whether it may
 * be downloaded without the admin choosing it.
 */
export function chooseSubtitles(
  candidates: readonly SubtitleCandidate[],
  context: ChoiceContext,
): Choice[] {
  return candidates
    .flatMap((offered) => {
      const candidate = bestRelease(offered, context);
      const rejected = rejectReason(candidate, context);
      return rejected === "language"
        ? []
        : [{ candidate, rejected, order: scores(candidate, context) }];
    })
    .toSorted((left, right) => compareScores(left.order, right.order))
    .map(({ candidate, rejected }) => {
      const level = matchLevel(candidate, context.videoRelease);
      let reason: ChoiceReason | null = rejected;
      if (reason === null && context.requireHash && level !== "hash") {
        reason = "needsHash";
      }
      if (reason === null && LEVEL_RANK[level] < LEVEL_RANK[context.minimumMatch]) {
        reason = "belowMinimumMatch";
      }
      return { candidate, level, reason, automatic: reason === null };
    });
}

/** The variant a result is saved as. */
export function variantOf({ candidate }: Choice): SubtitleVariant {
  if (candidate.forced) {
    return "forced";
  }
  return candidate.hearingImpaired ? "sdh" : "normal";
}
