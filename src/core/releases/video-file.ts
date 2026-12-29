import { parseRelease, PRE_RELEASE, qualityOf, UNSTATED, videoReleaseQuality } from "./parser";
import type { ParsedRelease, Quality } from "./types";

/** Sources that a name can also give by a more general word. */
const GENERAL: ReadonlyMap<string, readonly string[]> = new Map([
  ["WEB", ["WEB-DL", "WEB-Rip"]],
  ["BluRay", ["REMUX"]],
]);

/** What both say of one part, the more exact one; undefined when they contradict each other. */
function agreed(own: string | null, released: string | null): string | null | undefined {
  if (own === null || own === released || GENERAL.get(own)?.includes(released ?? "") === true) {
    return released;
  }
  return released === null || GENERAL.get(released)?.includes(own) === true ? own : undefined;
}

/**
 * The quality of a video file: the one its name gives, with a part that is
 * missing there taken from the release it comes from. A release that
 * contradicts the name is not believed; a file that gives only a resolution
 * then keeps that.
 */
export function videoFileQuality(named: ParsedRelease, releaseTitle: string): Quality | null {
  const own = qualityOf(named);
  // "BDRip" alone is of standard definition only as long as the release does not say more.
  if (own !== null && (named.resolution !== null || own.resolution === PRE_RELEASE)) {
    return own;
  }
  const release = parseRelease(releaseTitle);
  const resolution = agreed(named.resolution, release.resolution);
  const source = agreed(named.source, release.source);
  const contradicts = resolution === undefined || source === undefined;
  const together = contradicts
    ? named
    : { ...release, title: `${named.title} ${releaseTitle}`, resolution, source };
  const known = contradicts ? own : qualityOf(together);
  if (known !== null) {
    return known;
  }
  // Without a resolution there is only a custom to go by, which is no fact to store.
  return together.resolution === null || together.source !== null
    ? null
    : videoReleaseQuality(together);
}

/** Whether a video quality leaves its source open. */
export function isUnstated({ source }: Quality): boolean {
  return source === UNSTATED;
}
