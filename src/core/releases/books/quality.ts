import type { Quality } from "../types";

function ladder(source: string, formats: readonly string[]): readonly Quality[] {
  return formats.map((resolution) => ({ resolution, source }));
}

/** Best first; "Unstated" is an ebook whose name gives no format at all. */
export const EBOOK_QUALITIES = ladder("Ebook", ["EPUB", "AZW3", "MOBI", "PDF", "Unstated"]);

/** Best first; "Unstated" is an audiobook whose name gives none of these formats. */
export const AUDIOBOOK_QUALITIES = ladder("Audiobook", ["M4B", "MP3", "FLAC", "Unstated"]);

/** A FLAC audiobook counts as one of an unstated format in a profile that does not list it. */
export function asUnstated({ resolution, source }: Quality): Quality | null {
  return resolution === "FLAC" && source === "Audiobook"
    ? { resolution: "Unstated", source }
    : null;
}

export function parseBookQuality(input: string): Quality | null {
  const wanted = input.trim().toLowerCase();
  const found = [...EBOOK_QUALITIES, ...AUDIOBOOK_QUALITIES].find(
    (quality) => `${quality.resolution} ${quality.source}`.toLowerCase() === wanted,
  );
  return found ?? null;
}
