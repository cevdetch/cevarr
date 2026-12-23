import { libraryFor, type LibraryModule } from "../libraries";
import { MUSIC_QUALITIES } from "./music-quality";
import type { Quality } from "./types";

const HIGH = ["REMUX", "BluRay", "WEB-DL", "WEB", "WEB-Rip", "HDTV"];
const LOW = ["BluRay", "WEB-DL", "WEB", "WEB-Rip", "HDTV", "DVD", "DVDRip"];

function pair(resolution: string, sources: readonly string[]): Quality[] {
  return sources.map((source) => ({ resolution, source }));
}

/** Best first; what a release title of a video can say. */
const VIDEO_QUALITIES: readonly Quality[] = [
  ...pair("2160p", HIGH),
  ...pair("1080p", HIGH),
  ...pair("720p", HIGH.slice(1)),
  ...pair("576p", LOW),
  ...pair("480p", LOW),
];

export function qualityName(quality: Quality): string {
  return `${quality.resolution} ${quality.source}`;
}

/** Every quality a profile of this library can hold: its own ladder first, then the others. */
export function qualitiesFor(
  module: LibraryModule,
  ladder: readonly Quality[],
): readonly Quality[] {
  const known = libraryFor(module).media === "audio" ? MUSIC_QUALITIES : VIDEO_QUALITIES;
  const taken = new Set(ladder.map((quality) => qualityName(quality)));
  return [...ladder, ...known.filter((quality) => !taken.has(qualityName(quality)))];
}
