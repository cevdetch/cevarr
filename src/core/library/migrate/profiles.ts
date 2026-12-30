import { qualityName } from "../../releases/known-qualities";
import type { QualityProfile } from "../../releases/types";
import type { OldProfile } from "./types";

/** How much two lists have in common, from 0 to 1. */
function likeness(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  const all = left.union(right).size;
  return all === 0 ? 0 : left.intersection(right).size / all;
}

/** The profile most like the old one: of the same name, or else with the most qualities in common. */
export function closestProfile(
  old: Pick<OldProfile, "name" | "qualities">,
  profiles: readonly QualityProfile[],
  usualId: number | null,
): number | null {
  const named = profiles.find(({ name }) => name.toLowerCase() === old.name.toLowerCase());
  if (named !== undefined) {
    return named.id;
  }
  const wanted = new Set(old.qualities.map((quality) => qualityName(quality)));
  let best = { id: usualId, likeness: 0 };
  for (const { id, qualities } of profiles) {
    const found = likeness(wanted, new Set(qualities.map((quality) => qualityName(quality))));
    if (found > best.likeness || (found === best.likeness && found > 0 && id === usualId)) {
      best = { id, likeness: found };
    }
  }
  return best.id;
}
