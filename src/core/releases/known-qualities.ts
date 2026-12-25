import type { LibraryModule } from "../libraries";
import { rulesFor } from "./rules";
import type { Quality } from "./types";

export function qualityName(quality: Quality): string {
  return `${quality.resolution} ${quality.source}`;
}

/** Every quality a profile of this library can hold: its own ladder first, then the others. */
export function qualitiesFor(
  module: LibraryModule,
  ladder: readonly Quality[],
): readonly Quality[] {
  const known = rulesFor(module).qualities;
  const taken = new Set(ladder.map((quality) => qualityName(quality)));
  return [...ladder, ...known.filter((quality) => !taken.has(qualityName(quality)))];
}
