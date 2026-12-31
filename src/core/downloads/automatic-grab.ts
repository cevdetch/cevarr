import type { Release } from "../indexers/types";
import type { GrabDecision, PlannedGrab } from "../releases/grab-decision";
import { AlreadyGrabbedError } from "./already-grabbed-error";
import { ReleaseRejectedError } from "./release-rejected-error";
import { GrabReservedError } from "./service";
import type { DownloadService } from "./service";

interface GrabContext {
  readonly grabDecision: GrabDecision;
  readonly downloadsService: DownloadService;
}

/**
 * The one way an automatic search grabs what it planned. Returns the release
 * grabbed, or null when the target is no longer wanted or another grab holds
 * it; other failures are thrown. The fallbacks are tried in order, moving on
 * only when nothing can have been added.
 */
export async function grabIfStillWanted(context: GrabContext, planned: PlannedGrab): Promise<Release | null> {
  const { target, release, indexerId, fallbacks } = planned;
  const wanted = context.grabDecision
    .wantedTargets(target.itemId)
    .some(
      (entry) =>
        entry.episodeId === target.episodeId &&
        entry.versionId === target.versionId &&
        entry.upgradeFrom === target.upgradeFrom &&
        entry.languageFrom === target.languageFrom &&
        entry.replacement === target.replacement,
    );
  if (!wanted) {
    return null;
  }
  // No await between the check above and this call: grab reserves the target first.
  try {
    await context.downloadsService.grab({
      itemId: target.itemId,
      releaseTitle: release.title,
      link: release.link ?? "",
      indexerId,
      ...(target.episodeId === null ? {} : { episodeId: target.episodeId }),
      versionId: target.versionId,
      automatic: true,
    });
    return release;
  } catch (error) {
    if (error instanceof GrabReservedError) {
      return null;
    }
    const turnedDown = error instanceof ReleaseRejectedError || error instanceof AlreadyGrabbedError;
    const [next, ...rest] = fallbacks;
    if (turnedDown && next !== undefined) {
      return grabIfStillWanted(context, { target, ...next, fallbacks: rest });
    }
    throw error;
  }
}
