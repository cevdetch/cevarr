import type { Release } from "../indexers/types";
import { libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import { AUDIOBOOK_QUALITIES, EBOOK_QUALITIES, parseBookQuality, parseBookRelease } from "./books";
import { MUSIC_QUALITIES, parseMusicQuality } from "./music-quality";
import { parseMusicRelease } from "./music-title";
import { parseQuality, parseRelease } from "./parser";
import type { ParsedRelease, Quality } from "./types";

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

/** What an indexer says besides the title. A book release can need it to be read. */
export type ReleaseDetails = Pick<Release, "size" | "categories">;

export interface MediaRules {
  /** Reads a release title. */
  readonly parseRelease: (title: string, details?: ReleaseDetails) => ParsedRelease;
  /** Reads a stored quality of a file in the library. */
  readonly parseQuality: (quality: string) => Quality | null;
  /** Every quality of this media, best first. */
  readonly qualities: readonly Quality[];
}

function readBook(title: string, details?: ReleaseDetails): ParsedRelease {
  return parseBookRelease(title, {
    size: details?.size ?? 0,
    categories: details?.categories ?? [],
  });
}

const MEDIA_RULES: Readonly<Record<LibraryDefinition["media"], MediaRules>> = {
  video: { parseRelease, parseQuality, qualities: VIDEO_QUALITIES },
  audio: {
    parseRelease: parseMusicRelease,
    parseQuality: parseMusicQuality,
    qualities: MUSIC_QUALITIES,
  },
  text: { parseRelease: readBook, parseQuality: parseBookQuality, qualities: EBOOK_QUALITIES },
  speech: {
    parseRelease: readBook,
    parseQuality: parseBookQuality,
    qualities: AUDIOBOOK_QUALITIES,
  },
};

export function rulesFor(module: LibraryModule): MediaRules {
  return MEDIA_RULES[libraryFor(module).media];
}

/** Reads a release title the way the library's media is named. */
export function parseReleaseFor(
  module: LibraryModule,
  title: string,
  details?: ReleaseDetails,
): ParsedRelease {
  return rulesFor(module).parseRelease(title, details);
}

/** Reads a stored quality of a file in the library. */
export function parseQualityFor(module: LibraryModule, quality: string): Quality | null {
  return rulesFor(module).parseQuality(quality);
}
