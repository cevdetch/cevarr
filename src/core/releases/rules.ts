import type { Release } from "../indexers/types";
import { libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import { AUDIOBOOK_QUALITIES, EBOOK_QUALITIES, parseBookQuality, parseBookRelease } from "./books";
import { MUSIC_QUALITIES, parseMusicQuality } from "./music-quality";
import { parseMusicRelease } from "./music-title";
import {
  parseQuality,
  parseRelease,
  PRE_RELEASE,
  qualityOf,
  UNSTATED,
  VIDEO_CODECS,
  videoReleaseQuality,
} from "./parser";
import type { CustomFormatCondition, CustomFormatField, ParsedRelease, Quality } from "./types";
import { PRE_RELEASE_SOURCES } from "./video-source";

const HIGH = ["REMUX", "BluRay", "WEB-DL", "WEB", "WEB-Rip", "HDTV"];
const LOW = ["BluRay", "WEB-DL", "WEB", "WEB-Rip", "HDTV", "SDTV", "DVD", "DVDRip", "DVD-R"];

function pair(resolution: string, sources: readonly string[]): Quality[] {
  return sources.map((source) => ({ resolution, source }));
}

/** Best first; what a release title of a video can say. */
const VIDEO_QUALITIES: readonly Quality[] = [
  ...pair("2160p", [...HIGH, UNSTATED, "BR-DISK"]),
  ...pair("1080p", [...HIGH, UNSTATED, "BR-DISK", "Raw-HD"]),
  ...pair("720p", [...HIGH.slice(1), UNSTATED]),
  ...pair("576p", [...LOW, UNSTATED]),
  ...pair("480p", [...LOW, UNSTATED]),
  ...pair(PRE_RELEASE, PRE_RELEASE_SOURCES),
];

/** What an indexer says besides the title. A book release can need it to be read. */
export type ReleaseDetails = Pick<Release, "size" | "categories">;

export interface MediaRules {
  /** Reads a release title. */
  readonly parseRelease: (title: string, details?: ReleaseDetails) => ParsedRelease;
  /** The quality a release is judged by. */
  readonly releaseQuality: (parsed: ParsedRelease) => Quality | null;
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

const VIDEO_TERMS: Readonly<Partial<Record<CustomFormatField, ReadonlySet<string>>>> = {
  resolution: new Set(VIDEO_QUALITIES.map(({ resolution }) => resolution.toLowerCase())),
  source: new Set(VIDEO_QUALITIES.map(({ source }) => source.toLowerCase())),
  codec: new Set(VIDEO_CODECS.map((codec) => codec.toLowerCase())),
};

/** A condition that only the release of a video can meet. */
export function needsVideo({ field, operator, value }: CustomFormatCondition): boolean {
  if (operator === "isNot" || operator === "notContains") {
    return false;
  }
  return field === "hdr" || VIDEO_TERMS[field]?.has(value.trim().toLowerCase()) === true;
}

const MEDIA_RULES: Readonly<Record<LibraryDefinition["media"], MediaRules>> = {
  video: {
    parseRelease,
    releaseQuality: videoReleaseQuality,
    parseQuality,
    qualities: VIDEO_QUALITIES,
  },
  audio: {
    parseRelease: parseMusicRelease,
    releaseQuality: qualityOf,
    parseQuality: parseMusicQuality,
    qualities: MUSIC_QUALITIES,
  },
  text: {
    parseRelease: readBook,
    releaseQuality: qualityOf,
    parseQuality: parseBookQuality,
    qualities: EBOOK_QUALITIES,
  },
  speech: {
    parseRelease: readBook,
    releaseQuality: qualityOf,
    parseQuality: parseBookQuality,
    qualities: AUDIOBOOK_QUALITIES,
  },
};

export function rulesFor(module: LibraryModule): MediaRules {
  return MEDIA_RULES[libraryFor(module).media];
}

/** Reads a release title the way the library's media is named. */
export function parseReleaseFor(module: LibraryModule, title: string, details?: ReleaseDetails): ParsedRelease {
  return rulesFor(module).parseRelease(title, details);
}

/** Reads a stored quality of a file in the library. */
export function parseQualityFor(module: LibraryModule, quality: string): Quality | null {
  return rulesFor(module).parseQuality(quality);
}
