import { libraryFor, type LibraryModule } from "../libraries";
import { parseMusicQuality } from "./music-quality";
import { parseMusicRelease } from "./music-title";
import { parseQuality, parseRelease } from "./parser";
import type { ParsedRelease, Quality } from "./types";

/** Reads a release title the way the library's media is named. */
export function parseReleaseFor(module: LibraryModule, title: string): ParsedRelease {
  return libraryFor(module).media === "audio" ? parseMusicRelease(title) : parseRelease(title);
}

/** Reads a stored quality of a file in the library. */
export function parseQualityFor(module: LibraryModule, quality: string): Quality | null {
  return libraryFor(module).media === "audio" ? parseMusicQuality(quality) : parseQuality(quality);
}
